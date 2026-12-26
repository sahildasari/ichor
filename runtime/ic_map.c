/*
 * ic_map.c — SipHash-1-3 hasher and the insertion-ordered hash map behind
 *            Ichor's Map<K, V> and Set<T>.  API documentation: ic_map.h.
 */
#ifndef _POSIX_C_SOURCE
#define _POSIX_C_SOURCE 200809L /* clock_gettime, getpid, open/read/close */
#endif

#ifdef IC_MAP_CONFIG_H
#include IC_MAP_CONFIG_H
#endif

#include "ic_map.h"

#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <time.h>
#include <unistd.h>

#if defined(__linux__)
#include <sys/random.h>
#endif

#ifndef IC_MALLOC
#define IC_MALLOC(size) malloc(size)
#endif
#ifndef IC_REALLOC
#define IC_REALLOC(ptr, size) realloc((ptr), (size))
#endif
#ifndef IC_FREE
#define IC_FREE(ptr) free(ptr)
#endif
#ifndef IC_PANIC
#define IC_PANIC(msg) (fprintf(stderr, "panic: %s\n", (msg)), exit(70))
#endif

static _Noreturn void ic_map_panic(const char *msg) {
    IC_PANIC(msg);
    abort(); /* only reached if a custom IC_PANIC returns */
}

/* ======================================================================== */
/* SipHash-1-3                                                              */
/* ======================================================================== */

static inline uint64_t icm_load_le64(const unsigned char *p) {
    return (uint64_t)p[0] | (uint64_t)p[1] << 8 | (uint64_t)p[2] << 16 |
           (uint64_t)p[3] << 24 | (uint64_t)p[4] << 32 | (uint64_t)p[5] << 40 |
           (uint64_t)p[6] << 48 | (uint64_t)p[7] << 56;
}

/* The first n (0..7) bytes at p as a little-endian integer. */
static inline uint64_t icm_load_le_partial(const unsigned char *p, size_t n) {
    uint64_t x = 0;
    for (size_t i = 0; i < n; i++) x |= (uint64_t)p[i] << (8 * i);
    return x;
}

void ic_hasher_init_keyed(ic_hasher *h, uint64_t k0, uint64_t k1) {
    h->v0 = k0 ^ IC_SIP_V0;
    h->v1 = k1 ^ IC_SIP_V1;
    h->v2 = k0 ^ IC_SIP_V2;
    h->v3 = k1 ^ IC_SIP_V3;
    h->tail = 0;
    h->ntail = 0;
    h->len = 0;
}

void ic_hasher_write(ic_hasher *h, const void *data, size_t len) {
    if (len == 0) return;
    const unsigned char *p = (const unsigned char *)data;
    unsigned nt = h->ntail;
    h->len += (uint32_t)len;
    if (nt != 0) {
        size_t take = 8 - nt;
        if (take > len) take = len;
        h->tail |= icm_load_le_partial(p, take) << (8 * nt);
        nt += (unsigned)take;
        if (nt < 8) {
            h->ntail = nt;
            return;
        }
        ic_hasher_priv_compress(h, h->tail);
        p += take;
        len -= take;
    }
    while (len >= 8) {
        ic_hasher_priv_compress(h, icm_load_le64(p));
        p += 8;
        len -= 8;
    }
    h->tail = icm_load_le_partial(p, len);
    h->ntail = (uint32_t)len;
}

void ic_hasher_write_str(ic_hasher *h, const void *bytes, size_t len) {
    ic_hasher_write_u64(h, (uint64_t)len);
    ic_hasher_write(h, bytes, len);
}

/* ---- per-process key --------------------------------------------------- */

static pthread_once_t icm_key_once = PTHREAD_ONCE_INIT;
uint64_t ic_hash_priv_key[2];
int ic_hash_priv_key_ready;

static bool icm_key_from_getrandom(unsigned char *buf, size_t n) {
#if defined(__linux__)
    size_t got = 0;
    while (got < n) {
        ssize_t r = getrandom(buf + got, n - got, GRND_NONBLOCK);
        if (r > 0) {
            got += (size_t)r;
        } else if (r < 0 && errno == EINTR) {
            continue;
        } else {
            return false; /* ENOSYS, EAGAIN (pool not ready), ... */
        }
    }
    return true;
#else
    (void)buf;
    (void)n;
    return false;
#endif
}

static bool icm_key_from_urandom(unsigned char *buf, size_t n) {
    int fd;
    do {
        fd = open("/dev/urandom", O_RDONLY | O_CLOEXEC);
    } while (fd < 0 && errno == EINTR);
    if (fd < 0) return false;
    size_t got = 0;
    bool ok = true;
    while (got < n) {
        ssize_t r = read(fd, buf + got, n - got);
        if (r > 0) {
            got += (size_t)r;
        } else if (r < 0 && errno == EINTR) {
            continue;
        } else {
            ok = false;
            break;
        }
    }
    close(fd);
    return ok;
}

/* Last resort: not cryptographic, but different from run to run. */
static void icm_key_from_mixing(uint64_t key[2]) {
    ic_hasher h;
    struct timespec ts;
    int on_stack = 0;
    ic_hasher_init_keyed(&h, UINT64_C(0x9e3779b97f4a7c15), UINT64_C(0xbf58476d1ce4e5b9));
    if (clock_gettime(CLOCK_REALTIME, &ts) == 0) {
        ic_hasher_write_u64(&h, (uint64_t)ts.tv_sec);
        ic_hasher_write_u64(&h, (uint64_t)ts.tv_nsec);
    }
    if (clock_gettime(CLOCK_MONOTONIC, &ts) == 0) {
        ic_hasher_write_u64(&h, (uint64_t)ts.tv_sec);
        ic_hasher_write_u64(&h, (uint64_t)ts.tv_nsec);
    }
    ic_hasher_write_u64(&h, (uint64_t)time(NULL));
    ic_hasher_write_u64(&h, (uint64_t)clock());
    ic_hasher_write_u64(&h, (uint64_t)getpid());
    ic_hasher_write_u64(&h, (uint64_t)(uintptr_t)&on_stack); /* stack ASLR */
    ic_hasher_write_u64(&h, (uint64_t)(uintptr_t)&ic_hash_priv_key);  /* image ASLR */
    key[0] = ic_hasher_finish(&h);
    ic_hasher_write_u8(&h, 1);
    key[1] = ic_hasher_finish(&h);
}

static void icm_key_init(void) {
    unsigned char buf[16];
    if (icm_key_from_getrandom(buf, sizeof buf) || icm_key_from_urandom(buf, sizeof buf)) {
        ic_hash_priv_key[0] = icm_load_le64(buf);
        ic_hash_priv_key[1] = icm_load_le64(buf + 8);
    } else {
        icm_key_from_mixing(ic_hash_priv_key);
    }
    __atomic_store_n(&ic_hash_priv_key_ready, 1, __ATOMIC_RELEASE);
}

void ic_hash_priv_key_make(void) { pthread_once(&icm_key_once, icm_key_init); }

uint64_t ic_hash_bytes(const void *data, size_t len) {
    return ic_hash_bytes_inline(data, len);
}

uint64_t ic_hash_str(const void *bytes, size_t len) {
    ic_hasher h;
    ic_hasher_init(&h);
    ic_hasher_write_str(&h, bytes, len);
    return ic_hasher_finish(&h);
}

uint64_t ic_hash_u64(uint64_t x) {
    ic_hasher h;
    ic_hasher_init(&h);
    ic_hasher_write_u64(&h, x);
    return ic_hasher_finish(&h);
}

/* ======================================================================== */
/* Map                                                                      */
/* ======================================================================== */

#define IC_MAP_SMALL_CAP 8u             /* no index up to this many slots    */
#define IC_MAP_MIN_INDEX 32u
#define IC_MAP_COMPACT_MIN 16u
/* floor(2^32 * 2/3): the index has at most 2^32 cells, of which 2/3 refer to a slot. */
#define IC_MAP_MAX_ENTRIES ((size_t)2863311530u)
#define IC_MAP_NOT_FOUND SIZE_MAX

static inline unsigned char *icm_slot_at(const ic_map *m, size_t i) {
    return m->entries + i * m->stride;
}

/* The cell of a slot, given the hash of its key. */
static inline uint32_t icm_cell(const ic_map *m, uint64_t hash, size_t slot) {
    return (IC_MAP_FRAG(hash) & ~m->slot_mask) | (uint32_t)(slot + 2);
}

/* Writes a cell, and its copy after the end if it has one. */
static inline void icm_cell_set(ic_map *m, size_t pos, uint32_t cell) {
    m->index[pos] = cell;
    if (pos < IC_MAP_GROUP) m->index[m->index_mask + 1 + pos] = cell;
}

static inline bool icm_key_eq(const ic_map *m, const void *probe, const void *stored,
                          ic_map_eq_fn eq, void *ctx) {
    if (eq) return eq(probe, stored, ctx);
    return m->key_size == 0 || memcmp(probe, stored, m->key_size) == 0;
}

static bool icm_is_pow2(size_t n) {
    return n != 0 && (n & (n - 1)) == 0;
}

static void icm_init(ic_map *m, size_t key_size, size_t key_align, size_t val_size,
                     size_t val_align, bool str_keys) {
    if (!icm_is_pow2(key_align) || !icm_is_pow2(val_align) ||
        key_align > _Alignof(max_align_t) || val_align > _Alignof(max_align_t) ||
        key_size % key_align != 0 || val_size % val_align != 0) {
        ic_map_panic("ic_map_init: invalid alignment");
    }
    if (key_size > SIZE_MAX / 4 || val_size > SIZE_MAX / 4) {
        ic_map_panic("map capacity overflow");
    }
    ic_map_layout l = ic_map_priv_layout(key_size, key_align, val_size, val_align, str_keys);

    m->entries = NULL;
    m->hashes = NULL;
    m->index = NULL;
    m->len = 0;
    m->used = 0;
    m->head = 0;
    m->cap = 0;
    m->index_mask = 0;
    m->index_used = 0;
    m->slot_mask = 0;
    m->key_size = key_size;
    m->val_size = val_size;
    m->key_off = l.key_off;
    m->val_off = l.val_off;
    m->stride = l.stride;
    m->str_keys = str_keys;
}

void ic_map_init_aligned(ic_map *m, size_t key_size, size_t key_align,
                         size_t val_size, size_t val_align) {
    icm_init(m, key_size, key_align, val_size, val_align, false);
}

void ic_map_init(ic_map *m, size_t key_size, size_t val_size) {
    icm_init(m, key_size, ic_map_priv_align(key_size), val_size, ic_map_priv_align(val_size), false);
}

void ic_map_init_str(ic_map *m, size_t key_size, size_t val_size) {
    if (key_size < sizeof(ic_map_str_key)) ic_map_panic("ic_map_init_str: the key is too small");
    icm_init(m, key_size, ic_map_priv_align(key_size), val_size, ic_map_priv_align(val_size), true);
}

/* ---- index ------------------------------------------------------------- */

/* Put a key known to be absent into the index. */
static inline void icm_index_put(ic_map *m, uint64_t hash, size_t slot) {
    size_t mask = m->index_mask;
    size_t pos = (size_t)hash & mask;
    while (m->index[pos] != IC_MAP_EMPTY) pos = (pos + 1) & mask;
    icm_cell_set(m, pos, icm_cell(m, hash, slot));
    m->index_used++;
}

/* Index position of the cell that refers to `slot` (which must be live). */
static inline size_t icm_index_pos_of(const ic_map *m, uint64_t hash, size_t slot) {
    size_t mask = m->index_mask;
    size_t pos = (size_t)hash & mask;
    uint32_t cell = icm_cell(m, hash, slot);
    while (m->index[pos] != cell) pos = (pos + 1) & mask;
    return pos;
}

/* The entry of the cell at `pos` is gone.  Probes for other keys must still get past the cell,
 * unless they would stop right after it anyway. */
static void icm_index_erase(ic_map *m, size_t pos) {
    size_t mask = m->index_mask;
    if (m->index[(pos + 1) & mask] != IC_MAP_EMPTY) {
        icm_cell_set(m, pos, IC_MAP_GONE);
        return;
    }
    do {
        icm_cell_set(m, pos, IC_MAP_EMPTY);
        m->index_used--;
        pos = (pos - 1) & mask;
    } while (m->index[pos] == IC_MAP_GONE);
}

static void icm_index_rebuild(ic_map *m) {
    if (!m->index) return;
    memset(m->index, 0, (m->index_mask + 1 + IC_MAP_GROUP) * sizeof(uint32_t));
    m->index_used = 0;
    for (size_t i = m->head; i < m->used; i++) {
        if (m->hashes[i] != 0) icm_index_put(m, m->hashes[i], i);
    }
}

/* ---- lookup ------------------------------------------------------------ */

/* Slot number of `key`, or IC_MAP_NOT_FOUND.  When the map has an index,
 * *ipos receives the index position of the entry (if found) or of the empty
 * cell that ended the probe (if not). */
static size_t icm_lookup(const ic_map *m, uint64_t hash, const void *key,
                     ic_map_eq_fn eq, void *ctx, size_t *ipos) {
    uint64_t live = hash | IC_MAP_LIVE;
    if (!m->index) {
        for (size_t i = m->head; i < m->used; i++) {
            if (m->hashes[i] == live && icm_key_eq(m, key, icm_slot_at(m, i) + m->key_off, eq, ctx)) return i;
        }
        return IC_MAP_NOT_FOUND;
    }
    size_t mask = m->index_mask;
    size_t pos = (size_t)hash & mask;
    uint32_t frag = IC_MAP_FRAG(hash) & ~m->slot_mask;
    for (;;) {
        uint32_t cell = m->index[pos];
        if (cell == IC_MAP_EMPTY) {
            *ipos = pos;
            return IC_MAP_NOT_FOUND;
        }
        if (cell != IC_MAP_GONE && (cell & ~m->slot_mask) == frag) {
            size_t i = (size_t)(cell & m->slot_mask) - 2;
            if (m->hashes[i] == live && icm_key_eq(m, key, icm_slot_at(m, i) + m->key_off, eq, ctx)) {
                *ipos = pos;
                return i;
            }
        }
        pos = (pos + 1) & mask;
    }
}

/* ---- storage management ------------------------------------------------ */

/* Close the gaps left by removed slots, keeping order.  With fix_index the
 * index cells of moved entries are redirected (cost: one probe per moved
 * entry, independent of the index size); otherwise the caller rebuilds. */
static void icm_compact(ic_map *m, bool fix_index) {
    if (m->used == m->len) return; /* nothing was removed (so head == 0 too) */
    bool retarget = fix_index && m->index != NULL;
    size_t stride = m->stride;
    size_t w = 0;
    for (size_t r = m->head; r < m->used; r++) {
        uint64_t hash = m->hashes[r];
        if (hash == 0) continue;
        if (w != r) {
            memcpy(icm_slot_at(m, w), icm_slot_at(m, r), stride);
            m->hashes[w] = hash;
            /* slots are visited in order, so no other cell refers to slot w any more */
            if (retarget) icm_cell_set(m, icm_index_pos_of(m, hash, r), icm_cell(m, hash, w));
        }
        w++;
    }
    m->head = 0;
    m->used = w;
}

/* Slot capacity (>= want) and matching index size (0 = none) for `want`
 * entries. */
static size_t icm_plan_capacity(size_t want, size_t *index_cap) {
    if (want <= IC_MAP_SMALL_CAP) {
        *index_cap = 0;
        return want <= 4 ? 4 : IC_MAP_SMALL_CAP;
    }
    if (want > IC_MAP_MAX_ENTRIES) ic_map_panic("map too large");
    uint64_t need = (uint64_t)want + ((uint64_t)want + 1) / 2; /* ceil(1.5 want) */
    uint64_t cells = IC_MAP_MIN_INDEX;
    while (cells < need) cells <<= 1;
    if (cells > SIZE_MAX / sizeof(uint32_t) - IC_MAP_GROUP) ic_map_panic("map capacity overflow");
    *index_cap = (size_t)cells;
    return (size_t)(cells * 2 / 3);
}

/* Compact and re-allocate for at least `want` slots (want >= len). */
static void icm_set_capacity(ic_map *m, size_t want) {
    size_t new_index_cap;
    size_t new_cap = icm_plan_capacity(want, &new_index_cap);
    size_t old_index_cap = m->index ? m->index_mask + 1 : 0;
    bool same_index = new_index_cap == old_index_cap;

    icm_compact(m, same_index);

    if (new_cap != m->cap) {
        /* the slots, then the hashes at the next multiple of 8 */
        size_t each = m->stride + sizeof(uint64_t);
        if (new_cap > (SIZE_MAX / 2 - sizeof(uint64_t)) / each) ic_map_panic("map capacity overflow");
        size_t hashes_at = (new_cap * m->stride + 7) & ~(size_t)7;
        size_t bytes = hashes_at + new_cap * sizeof(uint64_t);
        size_t old_at = (size_t)((unsigned char *)m->hashes - m->entries);
        if (new_cap < m->cap) memmove(m->entries + hashes_at, m->hashes, m->used * sizeof(uint64_t));
        void *p = m->entries ? IC_REALLOC(m->entries, bytes) : IC_MALLOC(bytes);
        if (!p) ic_map_panic("out of memory");
        if (m->entries && new_cap > m->cap) {
            memmove((unsigned char *)p + hashes_at, (unsigned char *)p + old_at, m->used * sizeof(uint64_t));
        }
        m->entries = (unsigned char *)p;
        m->hashes = (uint64_t *)(void *)(m->entries + hashes_at);
        m->cap = new_cap;
    }
    if (!same_index) {
        if (m->index) {
            IC_FREE(m->index);
            m->index = NULL;
            m->index_mask = 0;
            m->index_used = 0;
        }
        if (new_index_cap) {
            void *p = IC_MALLOC((new_index_cap + IC_MAP_GROUP) * sizeof(uint32_t));
            if (!p) ic_map_panic("out of memory");
            m->index = (uint32_t *)p;
            m->index_mask = new_index_cap - 1;
            uint64_t slots = 4; /* a power of two above every slot number + 2 */
            while (slots < (uint64_t)new_cap + 2) slots <<= 1;
            m->slot_mask = (uint32_t)(slots - 1);
            icm_index_rebuild(m);
        }
    }
}

void ic_map_reserve(ic_map *m, size_t additional) {
    if (m->cap - m->used >= additional) return;
    if (additional > IC_MAP_MAX_ENTRIES - m->len) ic_map_panic("map too large");
    size_t need = m->len + additional;
    size_t tombs = m->used - m->len;
    /* Reclaiming removed slots in place is enough if it frees a constant
     * fraction of the capacity; otherwise grow geometrically, so that the
     * O(n) work here is paid for by O(n) insertions. */
    if (need <= m->cap && tombs >= m->cap / 4) {
        icm_compact(m, true);
        return;
    }
    icm_set_capacity(m, need > m->cap ? need : m->cap + 1);
}

/* ---- operations -------------------------------------------------------- */

void *ic_map_find_key(const ic_map *m, uint64_t hash, const void *key,
                      ic_map_eq_fn eq, void *ctx) {
    size_t ipos;
    size_t i = icm_lookup(m, hash, key, eq, ctx, &ipos);
    if (i == IC_MAP_NOT_FOUND) return NULL;
    return icm_slot_at(m, i) + m->key_off;
}

void *ic_map_find(const ic_map *m, uint64_t hash, const void *key,
                  ic_map_eq_fn eq, void *ctx) {
    size_t ipos;
    size_t i = icm_lookup(m, hash, key, eq, ctx, &ipos);
    if (i == IC_MAP_NOT_FOUND) return NULL;
    return icm_slot_at(m, i) + m->key_off + m->val_off;
}

void *ic_map_priv_add(ic_map *m, uint64_t hash, const void *key, size_t ipos) {
    if (m->used == m->cap) {
        ic_map_reserve(m, 1); /* may compact, re-allocate, re-index */
        ipos = SIZE_MAX;
    }
    /* every removal may leave a cell that is not empty: start afresh before they fill the index */
    if (m->index && m->index_used >= m->index_mask + 1 - (m->index_mask + 1) / 8) {
        icm_index_rebuild(m);
        ipos = SIZE_MAX;
    }
    size_t i = m->used;
    unsigned char *slot = icm_slot_at(m, i);
    m->hashes[i] = hash | IC_MAP_LIVE;
    if (m->str_keys) {
        ic_map_str_key k = ic_map_priv_str_key(key);
        uint64_t head = ic_priv_head8(k.ptr, (size_t)k.len);
        memcpy(slot, &head, sizeof head);
    }
    if (m->key_size) memcpy(slot + m->key_off, key, m->key_size);
    m->used = i + 1;
    m->len++;
    if (m->index) {
        if (ipos != SIZE_MAX) {
            icm_cell_set(m, ipos, icm_cell(m, hash, i));
            m->index_used++;
        } else {
            icm_index_put(m, hash, i);
        }
    }
    return slot + m->key_off + m->val_off;
}

void *ic_map_entry(ic_map *m, uint64_t hash, const void *key,
                   ic_map_eq_fn eq, void *ctx, bool *existed) {
    size_t ipos = SIZE_MAX;
    size_t i = icm_lookup(m, hash, key, eq, ctx, &ipos);
    if (existed) *existed = i != IC_MAP_NOT_FOUND;
    if (i != IC_MAP_NOT_FOUND) return icm_slot_at(m, i) + m->key_off + m->val_off;
    return ic_map_priv_add(m, hash, key, ipos);
}

bool ic_map_insert(ic_map *m, uint64_t hash, const void *key, const void *val,
                   ic_map_eq_fn eq, void *ctx, void *old_val_out) {
    bool existed;
    void *v = ic_map_entry(m, hash, key, eq, ctx, &existed);
    if (m->val_size) {
        if (existed && old_val_out) memcpy(old_val_out, v, m->val_size);
        memcpy(v, val, m->val_size);
    }
    return existed;
}

static void icm_remove_slot(ic_map *m, size_t i, size_t ipos, void *key_out, void *val_out) {
    unsigned char *k = icm_slot_at(m, i) + m->key_off;
    if (key_out && m->key_size) memcpy(key_out, k, m->key_size);
    if (val_out && m->val_size) memcpy(val_out, k + m->val_off, m->val_size);

    if (m->index) icm_index_erase(m, ipos);
    m->hashes[i] = 0;
    m->len--;

    if (m->len == 0) {
        m->head = 0;
        m->used = 0;
        return;
    }
    /* At least one live slot remains in [head, used), so these loops stop. */
    if (i + 1 == m->used) {
        do {
            m->used--;
        } while (m->hashes[m->used - 1] == 0);
    } else if (i == m->head) {
        do {
            m->head++;
        } while (m->hashes[m->head] == 0);
    }
    size_t removed = m->used - m->len;
    if (removed > m->len && removed >= IC_MAP_COMPACT_MIN) icm_compact(m, true);
}

bool ic_map_remove(ic_map *m, uint64_t hash, const void *key,
                   ic_map_eq_fn eq, void *ctx, void *key_out, void *val_out) {
    size_t ipos = 0;
    size_t i = icm_lookup(m, hash, key, eq, ctx, &ipos);
    if (i == IC_MAP_NOT_FOUND) return false;
    icm_remove_slot(m, i, ipos, key_out, val_out);
    return true;
}

void *ic_map_locate(const ic_map *m, uint64_t hash, const void *key, ic_map_eq_fn eq, uint64_t *ipos) {
    size_t at = 0;
    size_t i = icm_lookup(m, hash, key, eq, NULL, &at);
    *ipos = at;
    return i == IC_MAP_NOT_FOUND ? NULL : icm_slot_at(m, i) + m->key_off + m->val_off;
}

void ic_map_remove_at(ic_map *m, const void *val, uint64_t ipos, void *key_out, void *val_out) {
    icm_remove_slot(m, (size_t)((const unsigned char *)val - m->entries) / m->stride, (size_t)ipos, key_out, val_out);
}

static void icm_drop_all(ic_map *m, ic_map_drop_fn drop, void *ctx) {
    if (!drop) return;
    for (size_t i = m->head; i < m->used; i++) {
        if (m->hashes[i] != 0) {
            unsigned char *k = icm_slot_at(m, i) + m->key_off;
            drop(k, k + m->val_off, ctx);
        }
    }
}

void ic_map_clear(ic_map *m, ic_map_drop_fn drop, void *ctx) {
    icm_drop_all(m, drop, ctx);
    if (m->index && m->len) {
        size_t cells = m->index_mask + 1;
        if (m->len < cells / 16) {
            /* Few entries in a big table: empty their cells one by one
             * instead of sweeping the whole table. */
            for (size_t i = m->head; i < m->used; i++) {
                if (m->hashes[i] != 0) icm_index_erase(m, icm_index_pos_of(m, m->hashes[i], i));
            }
        } else {
            memset(m->index, 0, (cells + IC_MAP_GROUP) * sizeof(uint32_t));
            m->index_used = 0;
        }
    }
    m->len = 0;
    m->used = 0;
    m->head = 0;
}

void ic_map_free(ic_map *m, ic_map_drop_fn drop, void *ctx) {
    icm_drop_all(m, drop, ctx);
    if (m->entries) IC_FREE(m->entries);
    if (m->index) IC_FREE(m->index);
    m->entries = NULL;
    m->hashes = NULL;
    m->index = NULL;
    m->len = 0;
    m->used = 0;
    m->head = 0;
    m->cap = 0;
    m->index_mask = 0;
    m->index_used = 0;
}

void ic_map_clone(ic_map *dst, const ic_map *src, ic_map_clone_fn clone_key,
                  ic_map_clone_fn clone_val, void *ctx) {
    *dst = *src;
    dst->entries = NULL;
    dst->hashes = NULL;
    dst->index = NULL;
    dst->len = 0;
    dst->used = 0;
    dst->head = 0;
    dst->cap = 0;
    dst->index_mask = 0;
    dst->index_used = 0;
    if (src->len == 0) return;

    icm_set_capacity(dst, src->len);
    for (size_t i = src->head; i < src->used; i++) {
        const unsigned char *s = icm_slot_at(src, i);
        if (src->hashes[i] == 0) continue;
        unsigned char *d = icm_slot_at(dst, dst->used);
        const unsigned char *sk = s + src->key_off;
        unsigned char *dk = d + dst->key_off;
        dst->hashes[dst->used] = src->hashes[i];
        if (src->str_keys) memcpy(d, s, sizeof(uint64_t));
        if (clone_key) {
            clone_key(dk, sk, ctx);
        } else if (src->key_size) {
            memcpy(dk, sk, src->key_size);
        }
        if (src->val_size) {
            if (clone_val) {
                clone_val(dk + dst->val_off, sk + src->val_off, ctx);
            } else {
                memcpy(dk + dst->val_off, sk + src->val_off, src->val_size);
            }
        }
        dst->used++;
        dst->len++;
    }
    icm_index_rebuild(dst);
}
