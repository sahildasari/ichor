/*
 * ic_map.h — hashing and the insertion-ordered hash map behind Ichor's
 *            Map<K, V> and Set<T>  (SPEC.md §12).
 *
 * This file and ic_map.c are self-contained: they depend on libc (and
 * pthread_once) only, never on the rest of the runtime.
 *
 * ===========================================================================
 *  PART 1 — ic_hasher: streaming SipHash-1-3
 * ===========================================================================
 *
 * `ic_hasher` is the C representation of Ichor's `Hasher` (the `inout h`
 * argument of `Hash.hash`).  It is a plain 48-byte struct: no allocation, no
 * destructor, may be copied with `=` (a copy continues independently).
 *
 *   ic_hasher h;
 *   ic_hasher_init(&h);                  // keyed with the per-process key
 *   ic_hasher_write_u64(&h, x);          // any number of writes
 *   ic_hasher_write_str(&h, ptr, len);
 *   uint64_t hash = ic_hasher_finish(&h);
 *
 *  - ic_hasher_init          keys the hasher with a 128-bit key chosen once
 *                            per process (getrandom(), else /dev/urandom,
 *                            else a mix of clocks, pid and addresses).  The
 *                            key is created on first use; this is
 *                            thread-safe.  Two hashers initialised this way
 *                            in the same process agree; different processes
 *                            do not.  Never persist or transmit these hashes.
 *  - ic_hasher_init_keyed    explicit key, for deterministic tests.  With
 *                            k0/k1 the two little-endian halves of the 16 key
 *                            bytes the result is standard SipHash-1-3.
 *  - ic_hasher_write         appends raw bytes.  The hash depends only on the
 *                            concatenated byte stream, not on how it was
 *                            split into calls:  write("ab") == write("a"),
 *                            write("b").
 *  - ic_hasher_write_u8/16/32/64
 *                            append the integer as 1/2/4/8 little-endian
 *                            bytes (same result on every host).  For signed
 *                            integers cast to the unsigned type of the same
 *                            width; bool as u8 0/1; char as u32; usize as
 *                            u64; f64 by its bit pattern (the caller must
 *                            canonicalise -0.0 / NaN first if those compare
 *                            equal).
 *  - ic_hasher_write_str     appends the length as u64, then the bytes.  Use
 *                            this (not ic_hasher_write) for every
 *                            variable-length field — `str`, and the same
 *                            scheme "length, then elements" for lists — so
 *                            that ("ab","c") and ("a","bc") hash differently.
 *  - ic_hasher_finish        returns the 64-bit hash of everything written.
 *                            It does not modify the hasher: it may be called
 *                            repeatedly, and writing may continue afterwards.
 *
 * One-shot helpers keyed with the process key (each is exactly equal to
 * init + the named single write + finish, so they can be mixed freely with
 * the streaming form):
 *
 *   ic_hash_bytes(p, n)  ==  init, ic_hasher_write(p, n),     finish
 *   ic_hash_str(p, n)    ==  init, ic_hasher_write_str(p, n), finish
 *   ic_hash_u64(x)       ==  init, ic_hasher_write_u64(x),    finish
 *
 * Contract the code generator must uphold for `Hash`:  a == b  implies
 * hash(a) == hash(b), and the hash of a key must not change while the key is
 * stored in a map.
 *
 * ===========================================================================
 *  PART 2 — ic_map: type-erased, insertion-ordered hash map / set
 * ===========================================================================
 *
 * An `ic_map` stores fixed-size keys and values INLINE (by bytes).  It never
 * interprets them: it does not hash, compare, clone or destroy anything by
 * itself.  Every operation that needs one of those takes it from the caller:
 *
 *   - the 64-bit hash of the key        (`uint64_t hash` argument)
 *   - key equality                      (`ic_map_eq_fn eq`, `void *ctx`)
 *   - destruction / cloning             (callbacks of free / clear / clone)
 *
 * A map with val_size == 0 is a SET: it stores keys only.  Wherever this API
 * hands out a "value pointer", a set hands out the address of the stored key
 * (its value is a zero-sized object living there), so "non-NULL means found"
 * works the same for both.
 *
 * Iteration order is insertion order.  Replacing the value of an existing key
 * keeps the key's position.  Removing a key keeps the relative order of all
 * other keys.  A key that is removed and inserted again goes to the end.
 *
 * ---------------------------------------------------------------------------
 *  The struct
 * ---------------------------------------------------------------------------
 * `ic_map` is a plain struct (twelve machine words) whose fields are private.
 * It
 *   - must be initialised with ic_map_init / ic_map_init_aligned (or be the
 *     destination of ic_map_clone) before any other use;
 *   - owns heap memory once something was inserted: release with ic_map_free;
 *   - is trivially relocatable: moving a map is a memcpy / struct assignment
 *     of the struct, after which the source must be treated as uninitialised
 *     (do not free both);
 *   - init does not allocate, so `Map.new()` is free until the first insert.
 *
 * ---------------------------------------------------------------------------
 *  Layout and alignment
 * ---------------------------------------------------------------------------
 * ic_map_init(m, key_size, val_size)
 *     key_size = sizeof(K), val_size = sizeof(V) (0 for a set).  Alignment is
 *     derived from the size: the largest power of two dividing the size,
 *     capped at _Alignof(max_align_t).  Because sizeof(T) is always a
 *     multiple of _Alignof(T), this is sufficient for every C type that is
 *     not over-aligned, so pointers handed back by the map may be cast
 *     straight to `K *` / `V *`.  key_size == 0 is allowed (unit keys).
 * ic_map_init_aligned(m, key_size, key_align, val_size, val_align)
 *     same with explicit alignments (powers of two, <= _Alignof(max_align_t),
 *     dividing the respective size).  Use it to save padding when the real
 *     alignment is smaller than what the size suggests (e.g. char[16]).
 *
 * ---------------------------------------------------------------------------
 *  Callbacks
 * ---------------------------------------------------------------------------
 * typedef bool (*ic_map_eq_fn)(const void *probe, const void *stored, void *ctx);
 *     `probe` is the `key` pointer passed to the operation, `stored` points at
 *     a key inside the map.  Return true iff they are equal.  It is only
 *     called for stored keys whose hash equals the probe's hash (modulo one
 *     bit).  Passing eq == NULL means "bitwise": memcmp over key_size bytes —
 *     valid for integers, bool, char and padding-free aggregates of those;
 *     NOT for floats, pointers to data, or structs with padding.
 * typedef void (*ic_map_drop_fn)(void *key, void *val, void *ctx);
 *     destroy one stored entry in place (for a set, ignore `val`).
 * typedef void (*ic_map_clone_fn)(void *dst, const void *src, void *ctx);
 *     construct at `dst` (uninitialised storage) a deep copy of `*src`.
 *
 * `ctx` is passed through untouched (use NULL if not needed).  Callbacks must
 * not touch the map they are called for.
 *
 * ---------------------------------------------------------------------------
 *  Operations and their ownership protocol
 * ---------------------------------------------------------------------------
 * "Moves" below are byte copies (memcpy of key_size / val_size bytes); after a
 * move the source bytes must be treated as moved-from by whoever owns them.
 *
 * size_t ic_map_len(m)            number of entries.            O(1)
 * bool   ic_map_is_empty(m)
 *
 * void *ic_map_find(m, hash, key, eq, ctx)
 *     Pointer to the stored VALUE of `key`, or NULL if absent.  The value may
 *     be read and modified in place through the pointer (that is how
 *     `m[k] += 1` and `get` work).  For a set the result points at the stored
 *     key instead (a set's "value" is a zero-sized object at the key's
 *     address), so it is still a usable non-NULL "found" indicator.
 * void *ic_map_find_key(m, hash, key, eq, ctx)
 *     Same lookup, but returns the stored KEY (read-only: never modify a
 *     stored key in a way that changes its hash or equality).
 * ic_map_key_of(m, val_ptr) / ic_map_val_of(m, key_ptr)
 *     convert between the two pointers of one entry.
 *
 * bool ic_map_insert(m, hash, key, val, eq, ctx, old_val_out)
 *     Insert-or-replace.  `key` -> key_size bytes, `val` -> val_size bytes
 *     (ignored, may be NULL, for a set).
 *       returns false: the key was absent.  Key and value were MOVED into the
 *           map (appended at the end of the order).  `old_val_out` untouched.
 *       returns true: the key was present.  The STORED key is kept (and keeps
 *           its position); the map did NOT take the bytes at `key`, so the
 *           caller still owns that key and must drop it.  The new value was
 *           moved in; the old value was moved out to `old_val_out` (val_size
 *           bytes) and now belongs to the caller (return it as `Some(old)` or
 *           drop it).  If `old_val_out` is NULL the old value's bytes are
 *           simply overwritten — only correct when V needs no destructor.
 *     So `Map.insert(own k, own v) -> V?` is: call, and if true drop `k` and
 *     wrap *old_val_out.  `Set.insert(own v) -> bool` is: call with val NULL,
 *     and if true drop `v`; the Ichor result is the negation.
 *
 * void *ic_map_entry(m, hash, key, eq, ctx, &existed)
 *     Find-or-insert, returning the value pointer in both cases.
 *       *existed == true : nothing changed; the caller still owns `key` (drop
 *           it); the result points at the current value, which the caller may
 *           update, move out of, or drop-and-overwrite in place.
 *       *existed == false: the key was MOVED in and the result points at
 *           UNINITIALISED value storage that the caller MUST fully initialise
 *           before the next operation on this map.
 *     `existed` may be NULL if the caller does not care (only sensible when
 *     neither K nor V needs a destructor).  This is the cheap way to
 *     implement `m[k] = v` and counters.
 *
 * bool ic_map_remove(m, hash, key, eq, ctx, key_out, val_out)
 *     Returns false if absent (outputs untouched).  Otherwise unlinks the
 *     entry, MOVES the stored key to `key_out` (key_size bytes) and the stored
 *     value to `val_out` (val_size bytes) and returns true.  The caller now
 *     owns both and must drop them (or return the value).  Either output may
 *     be NULL, which discards those bytes WITHOUT running any destructor —
 *     only correct for types that need none.  The probe `key` is never
 *     consumed.  The order of the remaining entries is unchanged.
 *
 * void ic_map_clear(m, drop, ctx)
 *     Calls drop(key, val, ctx) for every entry in insertion order (skipped
 *     if drop == NULL), then makes the map empty.  Capacity is kept.
 * void ic_map_free(m, drop, ctx)
 *     Like clear, then releases all memory.  The map is left valid and empty
 *     (same key/value layout), so freeing twice or reusing it is harmless.
 *
 * void ic_map_reserve(m, additional)
 *     Makes room so that the next `additional` insertions of new keys do not
 *     allocate.  Purely an optimisation (`List`-to-`Map` conversions, map
 *     literals); never required.
 *
 * void ic_map_clone(dst, src, clone_key, clone_val, ctx)
 *     `dst` is UNINITIALISED on entry (do not pass a live map: it would
 *     leak) and afterwards an independent map with the same layout, the same
 *     entries and the same order.  Each key/value is produced by the clone
 *     callback; a NULL callback means "memcpy" (Copy types).  For a set pass
 *     clone_val == NULL.  `src` is not modified.
 *
 * bool ic_map_next(m, &cursor, &key, &val)
 *     Ordered iteration.  Start with `size_t cursor = 0`; each call yields
 *     the next entry in insertion order and returns true, or returns false at
 *     the end (and keeps returning false).  `key` / `val` receive pointers
 *     into the map (either may be NULL if not wanted; for a set `*val` is the
 *     key's address).  Values may be modified in place during iteration.
 *
 *         size_t cur = 0; void *k, *v;
 *         while (ic_map_next(&m, &cur, &k, &v)) { use(*(K *)k, *(V *)v); }
 *
 *     Iterating the whole map costs O(len); a single call is O(1) amortised.
 *     The first entry is `cursor = 0; ic_map_next(...)`, also O(1) amortised
 *     even after many removals at the front (FIFO use).
 *
 * ---------------------------------------------------------------------------
 *  Pointer and cursor validity
 * ---------------------------------------------------------------------------
 * Pointers returned by find / find_key / entry / next, and iteration cursors,
 * stay valid until the next call of insert, entry (when it inserts), remove,
 * clear, free or reserve on the same map.  Any of those may move entries.
 * The map does NOT detect modification during iteration (the Ichor compiler
 * rules it out statically).  The `key` / `val` arguments of insert, entry and
 * remove must not point into the storage of the map being modified (copy the
 * bytes out first); the probe key of find / find_key may.
 *
 * ---------------------------------------------------------------------------
 *  Complexity and limits
 * ---------------------------------------------------------------------------
 * find / insert / entry / remove: O(1) expected, amortised over growth and
 * over the compaction of removed slots.  Memory is not given back when
 * entries are removed (only by ic_map_free).  At most 2 863 311 530 entries;
 * exceeding that, or running out of memory, is a panic.
 *
 * A map is not thread-safe: concurrent use of ONE map needs external locking
 * (even for lookups racing with a writer).  Different maps may be used from
 * different threads freely.
 *
 * ---------------------------------------------------------------------------
 *  Worked example: Map<str, i64> with an owned string key
 * ---------------------------------------------------------------------------
 *     typedef struct { char *ptr; size_t len; } Str;
 *     static bool str_eq(const void *a, const void *b, void *ctx) {
 *         const Str *x = a, *y = b; (void)ctx;
 *         return x->len == y->len && memcmp(x->ptr, y->ptr, x->len) == 0;
 *     }
 *     static void entry_drop(void *k, void *v, void *ctx) {
 *         (void)v; (void)ctx; free(((Str *)k)->ptr);
 *     }
 *
 *     ic_map m;
 *     ic_map_init(&m, sizeof(Str), sizeof(int64_t));
 *
 *     Str k = make_str("apple"); int64_t v = 3, old;        // m.insert(k, v)
 *     if (ic_map_insert(&m, ic_hash_str(k.ptr, k.len), &k, &v, str_eq, NULL, &old))
 *         free(k.ptr);                                      // key not consumed
 *
 *     Str probe = { "apple", 5 };                           // m["apple"] += 1
 *     int64_t *p = ic_map_find(&m, ic_hash_str(probe.ptr, probe.len),
 *                              &probe, str_eq, NULL);
 *     if (p) *p += 1;
 *
 *     Str rk; int64_t rv;                                   // m.remove("apple")
 *     if (ic_map_remove(&m, ic_hash_str(probe.ptr, probe.len), &probe,
 *                       str_eq, NULL, &rk, &rv))
 *         free(rk.ptr);                                     // rv is the result
 *
 *     ic_map_free(&m, entry_drop, NULL);
 *
 * ===========================================================================
 *  Build-time hooks (consumed by ic_map.c only)
 * ===========================================================================
 * Each may be predefined (e.g. with -D, or in a header named by
 * -DIC_MAP_CONFIG_H='"ic_rt.h"', which ic_map.c includes first):
 *
 *   IC_MALLOC(size)        default malloc    must return memory aligned for
 *   IC_REALLOC(ptr, size)  default realloc   max_align_t, or NULL on failure
 *   IC_FREE(ptr)           default free      (only called with non-NULL)
 *   IC_PANIC(msg)          default: print "panic: <msg>\n" to stderr, exit(70)
 *
 * IC_PANIC is used for: "out of memory", "map capacity overflow",
 * "map too large" and invalid arguments to init.  It should not return (if it
 * does, ic_map.c calls abort()).
 */
#ifndef IC_MAP_H
#define IC_MAP_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>

#ifdef __cplusplus
extern "C" {
#endif

/* ------------------------------------------------------------------------ */
/* Hasher                                                                   */
/* ------------------------------------------------------------------------ */

typedef struct ic_hasher {
    uint64_t v0, v1, v2, v3; /* SipHash state                                */
    uint64_t tail;           /* pending input bytes, little-endian           */
    uint32_t ntail;          /* number of pending bytes, 0..7                */
    uint32_t len;            /* total bytes written (only mod 256 matters)   */
} ic_hasher;

void ic_hasher_init(ic_hasher *h);
void ic_hasher_init_keyed(ic_hasher *h, uint64_t k0, uint64_t k1);
void ic_hasher_write(ic_hasher *h, const void *data, size_t len);
void ic_hasher_write_str(ic_hasher *h, const void *bytes, size_t len);
uint64_t ic_hasher_finish(const ic_hasher *h);

uint64_t ic_hash_bytes(const void *data, size_t len);
uint64_t ic_hash_str(const void *bytes, size_t len);
uint64_t ic_hash_u64(uint64_t x);

/* Private helpers for the inline integer writes below. */
static inline uint64_t ic_hasher_priv_rotl(uint64_t x, unsigned r) {
    return (x << r) | (x >> (64 - r));
}

#define IC_HASHER_PRIV_SIPROUND(v0, v1, v2, v3)                               \
    do {                                                                      \
        v0 += v1; v1 = ic_hasher_priv_rotl(v1, 13); v1 ^= v0;                 \
        v0 = ic_hasher_priv_rotl(v0, 32);                                     \
        v2 += v3; v3 = ic_hasher_priv_rotl(v3, 16); v3 ^= v2;                 \
        v0 += v3; v3 = ic_hasher_priv_rotl(v3, 21); v3 ^= v0;                 \
        v2 += v1; v1 = ic_hasher_priv_rotl(v1, 17); v1 ^= v2;                 \
        v2 = ic_hasher_priv_rotl(v2, 32);                                     \
    } while (0)

/* Absorb one 64-bit little-endian message word (1 compression round). */
static inline void ic_hasher_priv_compress(ic_hasher *h, uint64_t m) {
    uint64_t v0 = h->v0, v1 = h->v1, v2 = h->v2, v3 = h->v3;
    v3 ^= m;
    IC_HASHER_PRIV_SIPROUND(v0, v1, v2, v3);
    v0 ^= m;
    h->v0 = v0; h->v1 = v1; h->v2 = v2; h->v3 = v3;
}

/* Append the low `nbytes` (1..8) bytes of x; bits above them must be zero. */
static inline void ic_hasher_priv_write_le(ic_hasher *h, uint64_t x, unsigned nbytes) {
    unsigned nt = h->ntail;
    h->len += nbytes;
    h->tail |= x << (8 * nt);
    if (nt + nbytes < 8) {
        h->ntail = nt + nbytes;
        return;
    }
    ic_hasher_priv_compress(h, h->tail);
    unsigned rem = nt + nbytes - 8; /* bytes of x that did not fit: 0..7 */
    h->tail = rem ? x >> (8 * (nbytes - rem)) : 0;
    h->ntail = rem;
}

static inline void ic_hasher_write_u8(ic_hasher *h, uint8_t x) {
    ic_hasher_priv_write_le(h, x, 1);
}
static inline void ic_hasher_write_u16(ic_hasher *h, uint16_t x) {
    ic_hasher_priv_write_le(h, x, 2);
}
static inline void ic_hasher_write_u32(ic_hasher *h, uint32_t x) {
    ic_hasher_priv_write_le(h, x, 4);
}
static inline void ic_hasher_write_u64(ic_hasher *h, uint64_t x) {
    ic_hasher_priv_write_le(h, x, 8);
}

/* ------------------------------------------------------------------------ */
/* Map                                                                      */
/* ------------------------------------------------------------------------ */

typedef bool (*ic_map_eq_fn)(const void *probe, const void *stored, void *ctx);
typedef void (*ic_map_drop_fn)(void *key, void *val, void *ctx);
typedef void (*ic_map_clone_fn)(void *dst, const void *src, void *ctx);

/*
 * All fields are private.  Representation (for maintainers):
 *
 *   entries   dense array of `cap` slots of `stride` bytes, in insertion
 *             order.  A slot is  [u64 tag][pad][key][pad][value][pad].
 *             tag == 0 marks a removed slot (tombstone); otherwise it is the
 *             key's hash with bit 63 forced to 1.  Slots [0, used) have been
 *             written; slots [0, head) are all tombstones.
 *   index     open-addressing table (linear probing, backward-shift
 *             deletion, power-of-two size, load <= 2/3) of u64 cells:
 *             0 = empty, else (low 32 bits of hash) << 32 | (slot number + 1).
 *             It holds live entries only.  NULL while the map has at most 8
 *             slots: such maps are searched linearly.
 */
typedef struct ic_map {
    unsigned char *entries;
    uint64_t *index;
    size_t len;        /* live entries                                       */
    size_t used;       /* slots in use, live + tombstones                    */
    size_t head;       /* no live slot below this                            */
    size_t cap;        /* slots allocated                                    */
    size_t index_mask; /* index size - 1 (0 when index == NULL)              */
    size_t key_size;
    size_t val_size;
    size_t key_off;    /* offset of the key within a slot                    */
    size_t val_off;    /* offset of the value RELATIVE TO THE KEY; 0 for sets */
    size_t stride;     /* slot size                                          */
} ic_map;

void ic_map_init(ic_map *m, size_t key_size, size_t val_size);
void ic_map_init_aligned(ic_map *m, size_t key_size, size_t key_align,
                         size_t val_size, size_t val_align);
void ic_map_free(ic_map *m, ic_map_drop_fn drop, void *ctx);
void ic_map_clear(ic_map *m, ic_map_drop_fn drop, void *ctx);
void ic_map_reserve(ic_map *m, size_t additional);

void *ic_map_find(const ic_map *m, uint64_t hash, const void *key,
                  ic_map_eq_fn eq, void *ctx);
void *ic_map_find_key(const ic_map *m, uint64_t hash, const void *key,
                      ic_map_eq_fn eq, void *ctx);
bool ic_map_insert(ic_map *m, uint64_t hash, const void *key, const void *val,
                   ic_map_eq_fn eq, void *ctx, void *old_val_out);
void *ic_map_entry(ic_map *m, uint64_t hash, const void *key,
                   ic_map_eq_fn eq, void *ctx, bool *existed);
bool ic_map_remove(ic_map *m, uint64_t hash, const void *key,
                   ic_map_eq_fn eq, void *ctx, void *key_out, void *val_out);
void ic_map_clone(ic_map *dst, const ic_map *src, ic_map_clone_fn clone_key,
                  ic_map_clone_fn clone_val, void *ctx);

static inline size_t ic_map_len(const ic_map *m) { return m->len; }
static inline bool ic_map_is_empty(const ic_map *m) { return m->len == 0; }

/* Stored key of the entry whose value pointer is `val`. */
static inline void *ic_map_key_of(const ic_map *m, void *val) {
    return (unsigned char *)val - m->val_off;
}
/* Value of the entry whose stored-key pointer is `key`. */
static inline void *ic_map_val_of(const ic_map *m, void *key) {
    return (unsigned char *)key + m->val_off;
}

/* Ordered iteration; see the comment at the top of this file. */
static inline bool ic_map_next(const ic_map *m, size_t *cursor, void **key, void **val) {
    size_t i = *cursor;
    size_t end = m->used;
    if (i < m->head) i = m->head;
    for (; i < end; i++) {
        unsigned char *slot = m->entries + i * m->stride;
        uint64_t tag;
        memcpy(&tag, slot, sizeof tag);
        if (tag != 0) {
            unsigned char *k = slot + m->key_off;
            if (key) *key = k;
            if (val) *val = k + m->val_off;
            *cursor = i + 1;
            return true;
        }
    }
    *cursor = i;
    return false;
}

#ifdef __cplusplus
}
#endif

#endif /* IC_MAP_H */
