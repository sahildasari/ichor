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
 * `ic_map` is a plain struct (sixteen machine words) whose fields are private.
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
 * ic_map_init_str(m, key_size, val_size)
 *     for keys that are text: K must begin with a pointer to the bytes and a
 *     uint64_t length (ic_map_str_key), and two keys must be equal exactly when
 *     those bytes are.  The map keeps the first 8 bytes of each key next to its
 *     hash, so that a lookup of a short key does not have to follow the
 *     pointer.  The bytes at the pointer must be readable when a key is
 *     inserted; the caller may then replace the stored key by one with the
 *     same text (a copy it owns).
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
#if defined(__SSE2__)
#include <emmintrin.h>
#endif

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

void ic_hasher_init_keyed(ic_hasher *h, uint64_t k0, uint64_t k1);
void ic_hasher_write(ic_hasher *h, const void *data, size_t len);
void ic_hasher_write_str(ic_hasher *h, const void *bytes, size_t len);

uint64_t ic_hash_bytes(const void *data, size_t len);
uint64_t ic_hash_str(const void *bytes, size_t len);
uint64_t ic_hash_u64(uint64_t x);

/*
 * The per-process key. Private: read it through ic_hash_key_get only, which creates it on
 * first use (after that it is one load and a predicted branch).
 */
extern uint64_t ic_hash_priv_key[2];
extern int ic_hash_priv_key_ready;
void ic_hash_priv_key_make(void);
static inline const uint64_t *ic_hash_key_get(void) {
    if (__builtin_expect(!__atomic_load_n(&ic_hash_priv_key_ready, __ATOMIC_ACQUIRE), 0)) {
        ic_hash_priv_key_make();
    }
    return ic_hash_priv_key;
}

#define IC_SIP_V0 UINT64_C(0x736f6d6570736575)
#define IC_SIP_V1 UINT64_C(0x646f72616e646f6d)
#define IC_SIP_V2 UINT64_C(0x6c7967656e657261)
#define IC_SIP_V3 UINT64_C(0x7465646279746573)

/* Private helpers for the inline functions below. */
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

static inline void ic_hasher_init(ic_hasher *h) {
    const uint64_t *key = ic_hash_key_get();
    h->v0 = key[0] ^ IC_SIP_V0;
    h->v1 = key[1] ^ IC_SIP_V1;
    h->v2 = key[0] ^ IC_SIP_V2;
    h->v3 = key[1] ^ IC_SIP_V3;
    h->tail = 0;
    h->ntail = 0;
    h->len = 0;
}

static inline uint64_t ic_hasher_finish(const ic_hasher *h) {
    uint64_t v0 = h->v0, v1 = h->v1, v2 = h->v2, v3 = h->v3;
    uint64_t b = ((uint64_t)h->len << 56) | h->tail;
    v3 ^= b;
    IC_HASHER_PRIV_SIPROUND(v0, v1, v2, v3);
    v0 ^= b;
    v2 ^= 0xff;
    IC_HASHER_PRIV_SIPROUND(v0, v1, v2, v3);
    IC_HASHER_PRIV_SIPROUND(v0, v1, v2, v3);
    IC_HASHER_PRIV_SIPROUND(v0, v1, v2, v3);
    return v0 ^ v1 ^ v2 ^ v3;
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

static inline uint64_t ic_priv_load64(const unsigned char *p) {
#if defined(__BYTE_ORDER__) && __BYTE_ORDER__ == __ORDER_LITTLE_ENDIAN__
    uint64_t x;
    memcpy(&x, p, 8);
    return x;
#else
    uint64_t x = 0;
    for (int i = 0; i < 8; i++) x |= (uint64_t)p[i] << (8 * i);
    return x;
#endif
}

/* The first min(n, 8) bytes at p as a little-endian integer, zero-extended.  Reads no byte
 * outside [p, p + n). */
static inline uint64_t ic_priv_head8(const unsigned char *p, size_t n) {
    if (n >= 8) return ic_priv_load64(p);
#if defined(__BYTE_ORDER__) && __BYTE_ORDER__ == __ORDER_LITTLE_ENDIAN__
    if (n >= 4) { /* two loads that may overlap (in equal bytes) */
        uint32_t lo, hi;
        memcpy(&lo, p, 4);
        memcpy(&hi, p + n - 4, 4);
        return (uint64_t)lo | (uint64_t)hi << (8 * (n - 4));
    }
#endif
    uint64_t x = 0;
    for (size_t i = 0; i < n; i++) x |= (uint64_t)p[i] << (8 * i);
    return x;
}

/*
 * SipHash-1-3 of a byte string in one call: the same value as ic_hash_bytes.  This is the
 * hash of a key that is a string and nothing else.  (ic_hasher_write_str also writes the
 * length first, to keep ("ab", "c") and ("a", "bc") apart; a lone string does not need that,
 * SipHash itself covers the length.)
 */
static inline uint64_t ic_hash_bytes_inline(const void *data, size_t len) {
    const unsigned char *p = (const unsigned char *)data;
    const uint64_t *key = ic_hash_key_get();
    uint64_t v0 = key[0] ^ IC_SIP_V0, v1 = key[1] ^ IC_SIP_V1;
    uint64_t v2 = key[0] ^ IC_SIP_V2, v3 = key[1] ^ IC_SIP_V3;
    uint64_t b = (uint64_t)len << 56;
    if (len < 8) {
        b |= ic_priv_head8(p, len);
    } else {
        const unsigned char *end = p + (len & ~(size_t)7);
        unsigned rest = (unsigned)(len & 7);
        for (; p != end; p += 8) {
            uint64_t m = ic_priv_load64(p);
            v3 ^= m;
            IC_HASHER_PRIV_SIPROUND(v0, v1, v2, v3);
            v0 ^= m;
        }
        if (rest) b |= ic_priv_load64(p + rest - 8) >> (64 - 8 * rest); /* the last 8 bytes */
    }
    v3 ^= b;
    IC_HASHER_PRIV_SIPROUND(v0, v1, v2, v3);
    v0 ^= b;
    v2 ^= 0xff;
    IC_HASHER_PRIV_SIPROUND(v0, v1, v2, v3);
    IC_HASHER_PRIV_SIPROUND(v0, v1, v2, v3);
    IC_HASHER_PRIV_SIPROUND(v0, v1, v2, v3);
    return v0 ^ v1 ^ v2 ^ v3;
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
 *   entries   dense array of `cap` slots of `stride` bytes, in insertion order. A slot is
 *             [key][pad][value][pad]; in a map made with ic_map_init_str it is
 *             [u64 head][key][pad][value][pad], where `head` holds the first 8 bytes of the
 *             key's text (ic_priv_head8).  Slots [0, used) have been written.
 *   hashes    in the same block, after the slots: for each slot the key's hash with bit 63
 *             forced to 1, or 0 if the entry was removed.  Slots [0, head) are all removed.
 *             A lookup through the index does not read this array.
 *   index     open-addressing table (linear probing, power-of-two size) of u32 cells.  The low
 *             bits of a cell (`slot_mask`) hold the slot number + 2, the others bits of the
 *             hash (IC_MAP_FRAG).  IC_MAP_EMPTY and IC_MAP_GONE (a removed entry: probes go
 *             on) are not cells of any slot.  At most 7/8 of the cells are not empty.  The
 *             first IC_MAP_GROUP cells are repeated after the last one, so that a group of
 *             cells can be read at any position.  NULL while the map has at most 8 slots:
 *             such maps are searched linearly.
 */
typedef struct ic_map {
    unsigned char *entries;
    uint64_t *hashes;
    uint32_t *index;
    size_t len;        /* live entries                                       */
    size_t used;       /* slots in use, live + removed                       */
    size_t head;       /* no live slot below this                            */
    size_t cap;        /* slots allocated                                    */
    size_t index_mask; /* index size - 1 (0 when index == NULL)              */
    size_t index_used; /* cells that are not empty                           */
    uint32_t slot_mask;
    bool str_keys;     /* the slots have a `head` word (ic_map_init_str)     */
    size_t key_size;
    size_t val_size;
    size_t key_off;    /* offset of the key within a slot                    */
    size_t val_off;    /* offset of the value RELATIVE TO THE KEY; 0 for sets */
    size_t stride;     /* slot size, at least 1                              */
} ic_map;

#define IC_MAP_EMPTY 0u
#define IC_MAP_GONE 1u
#define IC_MAP_GROUP 8u
/* The hash bits kept in index cells (before masking): not those that choose the position, nor
 * bit 63, which `hashes` does not store. */
#define IC_MAP_FRAG(hash) ((uint32_t)((hash) >> 31))

/* How a string key begins (ic_str of ic_rt.h does): text and length in bytes. */
typedef struct ic_map_str_key {
    const unsigned char *ptr;
    uint64_t len;
} ic_map_str_key;
/* (a copy: the bytes are those of another struct type, which C may not read as this one) */
static inline ic_map_str_key ic_map_priv_str_key(const void *key) {
    ic_map_str_key k;
    memcpy(&k, key, sizeof k);
    return k;
}

#define IC_MAP_LIVE (UINT64_C(1) << 63) /* set in the hash of every live slot */

void ic_map_init(ic_map *m, size_t key_size, size_t val_size);
void ic_map_init_aligned(ic_map *m, size_t key_size, size_t key_align,
                         size_t val_size, size_t val_align);
void ic_map_init_str(ic_map *m, size_t key_size, size_t val_size);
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

/* ---- lookups specialised by type ---------------------------------------- */

typedef struct ic_map_layout {
    size_t key_off, val_off, stride; /* as in ic_map */
} ic_map_layout;

/* Alignment implied by a size: its largest power-of-two divisor, capped. */
static inline size_t ic_map_priv_align(size_t size) {
    size_t a = size & (~size + 1); /* lowest set bit; 0 for size 0 */
    if (a == 0) return 1;
    return a > _Alignof(max_align_t) ? _Alignof(max_align_t) : a;
}

static inline ic_map_layout ic_map_priv_layout(size_t key_size, size_t key_align, size_t val_size,
                                               size_t val_align, bool str_keys) {
    ic_map_layout l;
    size_t words = str_keys ? sizeof(uint64_t) : 0;
    size_t align = str_keys ? sizeof(uint64_t) : 1;
    if (key_align > align) align = key_align;
    if (val_align > align) align = val_align;
    l.key_off = (words + key_align - 1) & ~(key_align - 1);
    size_t end = l.key_off + key_size, val_abs = l.key_off;
    if (val_size) {
        val_abs = (end + val_align - 1) & ~(val_align - 1);
        end = val_abs + val_size;
    }
    l.val_off = val_abs - l.key_off;
    l.stride = (end + align - 1) & ~(align - 1);
    if (l.stride == 0) l.stride = 1;
    return l;
}

/* Out of line: appends a key known to be absent.  `ipos` is the index cell to fill, or
 * SIZE_MAX if the map has no index.  Returns the uninitialised value. */
void *ic_map_priv_add(ic_map *m, uint64_t hash, const void *key, size_t ipos);

/* Bit i of the result: do the hash bits of cells[i] equal `frag`?  Bit i of *empty: is the cell empty? */
static inline unsigned ic_map_priv_group(const uint32_t *cells, uint32_t slot_mask, uint32_t frag, unsigned *empty) {
#if defined(__SSE2__)
    __m128i a = _mm_loadu_si128((const __m128i *)(const void *)cells);
    __m128i b = _mm_loadu_si128((const __m128i *)(const void *)(cells + 4));
    __m128i keep = _mm_set1_epi32((int)~slot_mask), want = _mm_set1_epi32((int)frag), none = _mm_setzero_si128();
    __m128i hit = _mm_packs_epi32(_mm_cmpeq_epi32(_mm_and_si128(a, keep), want),
                                  _mm_cmpeq_epi32(_mm_and_si128(b, keep), want));
    __m128i gap = _mm_packs_epi32(_mm_cmpeq_epi32(a, none), _mm_cmpeq_epi32(b, none));
    unsigned bits = (unsigned)_mm_movemask_epi8(_mm_packs_epi16(hit, gap));
    *empty = bits >> 8;
    return bits & 0xFF;
#else
    unsigned hit = 0, gap = 0;
    for (unsigned i = 0; i < IC_MAP_GROUP; i++) {
        hit |= (unsigned)((cells[i] & ~slot_mask) == frag) << i;
        gap |= (unsigned)(cells[i] == IC_MAP_EMPTY) << i;
    }
    *empty = gap;
    return hit;
#endif
}

typedef uint64_t (*ic_map_hash_fn)(const void *key);

/*
 * The body of a lookup with everything about the type known when it is compiled: pass the
 * sizes given to ic_map_init (or ic_map_init_str, then str_keys = true) as constants and
 * visible functions as `hash_of` and `eq`, and what is left is the probe loop with the
 * comparison inline.  Semantics and pointer validity are those of ic_map_find.  A string key of
 * at most 8 bytes is compared within the slot; its text elsewhere in memory is not read, nor is
 * `eq` called.  `*hash` receives the hash of the key, `*ipos` the index position of the entry,
 * or of the empty cell that ended the probe (SIZE_MAX if the map has no index).
 */
__attribute__((always_inline)) static inline void *
ic_map_priv_probe(const ic_map *m, ic_map_hash_fn hash_of, const void *key, ic_map_eq_fn eq,
                  size_t key_size, size_t val_size, bool str_keys, uint64_t *hash, size_t *ipos) {
    ic_map_layout l = ic_map_priv_layout(key_size, ic_map_priv_align(key_size), val_size,
                                         ic_map_priv_align(val_size), str_keys);
    uint64_t head = 0, text_len = 0;
    if (str_keys) {
        ic_map_str_key k = ic_map_priv_str_key(key);
        text_len = k.len;
        head = ic_priv_head8(k.ptr, (size_t)k.len);
    }
    uint64_t h = *hash = hash_of(key);
    unsigned char *entries = m->entries;
    const uint32_t *index = m->index;
#define IC_MAP_PRIV_TRY(i)                                                                          \
    do {                                                                                            \
        unsigned char *slot = entries + (i) * l.stride;                                             \
        unsigned char *stored = slot + l.key_off;                                                   \
        if (str_keys) {                                                                             \
            uint64_t have;                                                                          \
            memcpy(&have, slot, sizeof have);                                                       \
            if (have == head && ic_map_priv_str_key(stored).len == text_len &&                      \
                (text_len <= 8 || eq(key, stored, NULL))) return stored + l.val_off;                \
        } else if (eq(key, stored, NULL)) {                                                         \
            return stored + l.val_off;                                                              \
        }                                                                                           \
    } while (0)
    if (index) {
        size_t mask = m->index_mask, pos = (size_t)h & mask;
        uint32_t slot_mask = m->slot_mask, frag = IC_MAP_FRAG(h) & ~slot_mask;
        for (;;) {
            unsigned empty, hit = ic_map_priv_group(index + pos, slot_mask, frag, &empty);
            for (; hit; hit &= hit - 1) {
                uint32_t cell = index[pos + (unsigned)__builtin_ctz(hit)] & slot_mask;
                if (__builtin_expect(cell > IC_MAP_GONE, 1)) {
                    size_t i = (size_t)cell - 2;
                    *ipos = (pos + (unsigned)__builtin_ctz(hit)) & mask;
                    IC_MAP_PRIV_TRY(i);
                }
            }
            if (__builtin_expect(empty != 0, 1)) {
                *ipos = (pos + (unsigned)__builtin_ctz(empty)) & mask;
                return NULL;
            }
            pos = (pos + IC_MAP_GROUP) & mask;
        }
    }
    *ipos = SIZE_MAX;
    for (size_t i = m->head, used = m->used; i < used; i++) {
        if (m->hashes[i] == (h | IC_MAP_LIVE)) IC_MAP_PRIV_TRY(i);
    }
#undef IC_MAP_PRIV_TRY
    return NULL;
}

__attribute__((always_inline)) static inline void *
ic_map_find_inline(const ic_map *m, ic_map_hash_fn hash_of, const void *key, ic_map_eq_fn eq,
                   size_t key_size, size_t val_size, bool str_keys) {
    size_t ipos;
    uint64_t hash;
    if (m->len == 0) return NULL;
    return ic_map_priv_probe(m, hash_of, key, eq, key_size, val_size, str_keys, &hash, &ipos);
}

/* ic_map_entry, specialised like ic_map_find_inline; the insertion is out of line. */
__attribute__((always_inline)) static inline void *
ic_map_entry_inline(ic_map *m, ic_map_hash_fn hash_of, const void *key, ic_map_eq_fn eq,
                    size_t key_size, size_t val_size, bool str_keys, bool *existed) {
    size_t ipos;
    uint64_t hash;
    void *v = ic_map_priv_probe(m, hash_of, key, eq, key_size, val_size, str_keys, &hash, &ipos);
    *existed = v != NULL;
    if (v) return v;
    return ic_map_priv_add(m, hash, key, ipos);
}

/* What generated code calls: specialised when it is optimised, else the shared functions. */
#ifdef __OPTIMIZE__
#define ic_map_find_t(m, hash_of, key, eq, ks, vs, str) ic_map_find_inline(m, hash_of, key, eq, ks, vs, str)
#define ic_map_entry_t(m, hash_of, key, eq, ks, vs, str, existed)                                   \
    ic_map_entry_inline(m, hash_of, key, eq, ks, vs, str, existed)
#define ic_hash_text(p, n) ic_hash_bytes_inline(p, n)
#else
#define ic_map_find_t(m, hash_of, key, eq, ks, vs, str) ic_map_find(m, hash_of(key), key, eq, NULL)
#define ic_map_entry_t(m, hash_of, key, eq, ks, vs, str, existed) ic_map_entry(m, hash_of(key), key, eq, NULL, existed)
#define ic_hash_text(p, n) ic_hash_bytes(p, n)
#endif

/* Two steps of a removal: ic_map_locate finds the value (or NULL) and the index position, and
 * ic_map_remove_at takes both, before the map changes.  The outputs are those of ic_map_remove. */
__attribute__((always_inline)) static inline void *
ic_map_locate_inline(const ic_map *m, ic_map_hash_fn hash_of, const void *key, ic_map_eq_fn eq,
                     size_t key_size, size_t val_size, bool str_keys, uint64_t *ipos) {
    size_t at = 0;
    uint64_t hash;
    if (m->len == 0) return NULL;
    void *v = ic_map_priv_probe(m, hash_of, key, eq, key_size, val_size, str_keys, &hash, &at);
    *ipos = at;
    return v;
}
void *ic_map_locate(const ic_map *m, uint64_t hash, const void *key, ic_map_eq_fn eq, uint64_t *ipos);
void ic_map_remove_at(ic_map *m, const void *val, uint64_t ipos, void *key_out, void *val_out);
#ifdef __OPTIMIZE__
#define ic_map_locate_t(m, hash_of, key, eq, ks, vs, str, ipos)                                     \
    ic_map_locate_inline(m, hash_of, key, eq, ks, vs, str, ipos)
#else
#define ic_map_locate_t(m, hash_of, key, eq, ks, vs, str, ipos) ic_map_locate(m, hash_of(key), key, eq, ipos)
#endif

/* Ordered iteration; see the comment at the top of this file. */
static inline bool ic_map_next(const ic_map *m, size_t *cursor, void **key, void **val) {
    size_t i = *cursor;
    size_t end = m->used;
    if (m->len != end) { /* some entries were removed */
        if (i < m->head) i = m->head;
        while (i < end && m->hashes[i] == 0) i++;
    }
    if (i < end) {
        unsigned char *k = m->entries + i * m->stride + m->key_off;
        if (key) *key = k;
        if (val) *val = k + m->val_off;
        *cursor = i + 1;
        return true;
    }
    *cursor = i;
    return false;
}

#ifdef __cplusplus
}
#endif

#endif /* IC_MAP_H */
