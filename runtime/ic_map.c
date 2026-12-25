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
    h->v0 = k0 ^ UINT64_C(0x736f6d6570736575);
    h->v1 = k1 ^ UINT64_C(0x646f72616e646f6d);
    h->v2 = k0 ^ UINT64_C(0x6c7967656e657261);
    h->v3 = k1 ^ UINT64_C(0x7465646279746573);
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

uint64_t ic_hasher_finish(const ic_hasher *h) {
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

/* ---- per-process key --------------------------------------------------- */

static pthread_once_t icm_key_once = PTHREAD_ONCE_INIT;
static uint64_t icm_key[2];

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
    ic_hasher_write_u64(&h, (uint64_t)(uintptr_t)&icm_key);  /* image ASLR */
    key[0] = ic_hasher_finish(&h);
    ic_hasher_write_u8(&h, 1);
    key[1] = ic_hasher_finish(&h);
}

static void icm_key_init(void) {
    unsigned char buf[16];
    if (icm_key_from_getrandom(buf, sizeof buf) || icm_key_from_urandom(buf, sizeof buf)) {
        icm_key[0] = icm_load_le64(buf);
        icm_key[1] = icm_load_le64(buf + 8);
    } else {
        icm_key_from_mixing(icm_key);
    }
}

void ic_hasher_init(ic_hasher *h) {
    pthread_once(&icm_key_once, icm_key_init);
    ic_hasher_init_keyed(h, icm_key[0], icm_key[1]);
}

uint64_t ic_hash_bytes(const void *data, size_t len) {
    ic_hasher h;
    ic_hasher_init(&h);
    ic_hasher_write(&h, data, len);
    return ic_hasher_finish(&h);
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

#define IC_MAP_LIVE (UINT64_C(1) << 63) /* set in the tag of every live slot */
#define IC_MAP_SMALL_CAP 8u             /* no index up to this many slots    */
#define IC_MAP_MIN_INDEX 32u
#define IC_MAP_COMPACT_MIN 16u
/* floor(2^32 * 2/3): the index has at most 2^32 cells at load <= 2/3. */
#define IC_MAP_MAX_ENTRIES ((size_t)2863311530u)
#define IC_MAP_NOT_FOUND SIZE_MAX

static inline unsigned char *icm_slot_at(const ic_map *m, size_t i) {
    return m->entries + i * m->stride;
}

static inline uint64_t icm_slot_tag(const unsigned char *slot) {
    uint64_t t;
    memcpy(&t, slot, sizeof t);
    return t;
}

static inline void icm_slot_set_tag(unsigned char *slot, uint64_t t) {
    memcpy(slot, &t, sizeof t);
}

static inline uint64_t icm_index_cell(uint32_t frag, size_t slot) {
    return (uint64_t)frag << 32 | (uint64_t)(slot + 1);
}

static inline bool icm_key_eq(const ic_map *m, const void *probe, const void *stored,
                          ic_map_eq_fn eq, void *ctx) {
    if (eq) return eq(probe, stored, ctx);
    return m->key_size == 0 || memcmp(probe, stored, m->key_size) == 0;
}

static size_t icm_round_up(size_t n, size_t align) {
    return (n + align - 1) & ~(align - 1);
}

static bool icm_is_pow2(size_t n) {
    return n != 0 && (n & (n - 1)) == 0;
}

/* Alignment implied by a size: its largest power-of-two divisor, capped. */
static size_t icm_align_for_size(size_t size) {
    size_t a = size & (~size + 1); /* lowest set bit; 0 for size 0 */
    if (a == 0) return 1;
    return a > _Alignof(max_align_t) ? _Alignof(max_align_t) : a;
}

void ic_map_init_aligned(ic_map *m, size_t key_size, size_t key_align,
                         size_t val_size, size_t val_align) {
    if (!icm_is_pow2(key_align) || !icm_is_pow2(val_align) ||
        key_align > _Alignof(max_align_t) || val_align > _Alignof(max_align_t) ||
        key_size % key_align != 0 || val_size % val_align != 0) {
        ic_map_panic("ic_map_init: invalid alignment");
    }
    if (key_size > SIZE_MAX / 4 || val_size > SIZE_MAX / 4) {
        ic_map_panic("map capacity overflow");
    }
    size_t slot_align = sizeof(uint64_t);
    if (key_align > slot_align) slot_align = key_align;
    if (val_align > slot_align) slot_align = val_align;

    size_t key_off = icm_round_up(sizeof(uint64_t), key_align);
    size_t val_abs = val_size ? icm_round_up(key_off + key_size, val_align) : key_off;

    m->entries = NULL;
    m->index = NULL;
    m->len = 0;
    m->used = 0;
    m->head = 0;
    m->cap = 0;
    m->index_mask = 0;
    m->key_size = key_size;
    m->val_size = val_size;
    m->key_off = key_off;
    m->val_off = val_abs - key_off;
    m->stride = icm_round_up((val_size ? val_abs + val_size : key_off + key_size), slot_align);
}

void ic_map_init(ic_map *m, size_t key_size, size_t val_size) {
    ic_map_init_aligned(m, key_size, icm_align_for_size(key_size), val_size,
                        icm_align_for_size(val_size));
}

/* ---- index ------------------------------------------------------------- */

/* Put a key known to be absent into the index. */
static inline void icm_index_put(ic_map *m, uint32_t frag, size_t slot) {
    size_t mask = m->index_mask;
    size_t pos = frag & mask;
    while (m->index[pos] != 0) pos = (pos + 1) & mask;
    m->index[pos] = icm_index_cell(frag, slot);
}

/* Index position of the cell that refers to `slot` (which must be live). */
static inline size_t icm_index_pos_of(const ic_map *m, uint32_t frag, size_t slot) {
    size_t mask = m->index_mask;
    size_t pos = frag & mask;
    while ((uint32_t)m->index[pos] != (uint32_t)(slot + 1)) pos = (pos + 1) & mask;
    return pos;
}

/* Empty the cell at `pos`, shifting later cells of the same run back so that
 * no probe sequence is broken (no index tombstones are ever needed). */
static void icm_index_erase(ic_map *m, size_t pos) {
    uint64_t *ix = m->index;
    size_t mask = m->index_mask;
    size_t hole = pos, j = pos;
    for (;;) {
        j = (j + 1) & mask;
        uint64_t cell = ix[j];
        if (cell == 0) break;
        size_t home = (size_t)(cell >> 32) & mask;
        /* The cell may move into the hole iff the hole lies on its probe
         * path, i.e. cyclically within [home, j). */
        if (((j - home) & mask) >= ((j - hole) & mask)) {
            ix[hole] = cell;
            hole = j;
        }
    }
    ix[hole] = 0;
}

static void icm_index_rebuild(ic_map *m) {
    if (!m->index) return;
    memset(m->index, 0, (m->index_mask + 1) * sizeof(uint64_t));
    for (size_t i = m->head; i < m->used; i++) {
        uint64_t tag = icm_slot_tag(icm_slot_at(m, i));
        if (tag != 0) icm_index_put(m, (uint32_t)tag, i);
    }
}

/* ---- lookup ------------------------------------------------------------ */

/* Slot number of `key`, or IC_MAP_NOT_FOUND.  When the map has an index,
 * *ipos receives the index position of the entry (if found) or of the empty
 * cell that ended the probe (if not). */
static size_t icm_lookup(const ic_map *m, uint64_t hash, const void *key,
                     ic_map_eq_fn eq, void *ctx, size_t *ipos) {
    uint64_t tag = hash | IC_MAP_LIVE;
    if (!m->index) {
        for (size_t i = m->head; i < m->used; i++) {
            const unsigned char *slot = icm_slot_at(m, i);
            if (icm_slot_tag(slot) == tag && icm_key_eq(m, key, slot + m->key_off, eq, ctx)) {
                return i;
            }
        }
        return IC_MAP_NOT_FOUND;
    }
    const uint64_t *ix = m->index;
    size_t mask = m->index_mask;
    uint32_t frag = (uint32_t)hash;
    size_t pos = frag & mask;
    for (;;) {
        uint64_t cell = ix[pos];
        if (cell == 0) {
            *ipos = pos;
            return IC_MAP_NOT_FOUND;
        }
        if ((uint32_t)(cell >> 32) == frag) {
            size_t i = (size_t)(uint32_t)cell - 1;
            const unsigned char *slot = icm_slot_at(m, i);
            if (icm_slot_tag(slot) == tag && icm_key_eq(m, key, slot + m->key_off, eq, ctx)) {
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
    if (m->used == m->len) return; /* no tombstones (so head == 0 too) */
    bool retarget = fix_index && m->index != NULL;
    size_t stride = m->stride;
    size_t w = 0;
    for (size_t r = m->head; r < m->used; r++) {
        unsigned char *src = icm_slot_at(m, r);
        uint64_t tag = icm_slot_tag(src);
        if (tag == 0) continue;
        if (w != r) {
            memcpy(icm_slot_at(m, w), src, stride);
            if (retarget) {
                uint32_t frag = (uint32_t)tag;
                m->index[icm_index_pos_of(m, frag, r)] = icm_index_cell(frag, w);
            }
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
    if (cells > SIZE_MAX / sizeof(uint64_t)) ic_map_panic("map capacity overflow");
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
        if (new_cap > SIZE_MAX / m->stride) ic_map_panic("map capacity overflow");
        size_t bytes = new_cap * m->stride;
        void *p = m->entries ? IC_REALLOC(m->entries, bytes) : IC_MALLOC(bytes);
        if (!p) ic_map_panic("out of memory");
        m->entries = (unsigned char *)p;
        m->cap = new_cap;
    }
    if (!same_index) {
        if (m->index) {
            IC_FREE(m->index);
            m->index = NULL;
            m->index_mask = 0;
        }
        if (new_index_cap) {
            void *p = IC_MALLOC(new_index_cap * sizeof(uint64_t));
            if (!p) ic_map_panic("out of memory");
            m->index = (uint64_t *)p;
            m->index_mask = new_index_cap - 1;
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

void *ic_map_entry(ic_map *m, uint64_t hash, const void *key,
                   ic_map_eq_fn eq, void *ctx, bool *existed) {
    size_t ipos = 0;
    size_t i = icm_lookup(m, hash, key, eq, ctx, &ipos);
    if (i != IC_MAP_NOT_FOUND) {
        if (existed) *existed = true;
        return icm_slot_at(m, i) + m->key_off + m->val_off;
    }
    if (existed) *existed = false;

    bool ipos_valid = m->index != NULL;
    if (m->used == m->cap) {
        ic_map_reserve(m, 1); /* may compact, re-allocate, re-index */
        ipos_valid = false;
    }
    i = m->used;
    unsigned char *slot = icm_slot_at(m, i);
    icm_slot_set_tag(slot, hash | IC_MAP_LIVE);
    if (m->key_size) memcpy(slot + m->key_off, key, m->key_size);
    m->used = i + 1;
    m->len++;
    if (m->index) {
        uint32_t frag = (uint32_t)hash;
        if (ipos_valid) {
            m->index[ipos] = icm_index_cell(frag, i);
        } else {
            icm_index_put(m, frag, i);
        }
    }
    return slot + m->key_off + m->val_off;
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

bool ic_map_remove(ic_map *m, uint64_t hash, const void *key,
                   ic_map_eq_fn eq, void *ctx, void *key_out, void *val_out) {
    size_t ipos = 0;
    size_t i = icm_lookup(m, hash, key, eq, ctx, &ipos);
    if (i == IC_MAP_NOT_FOUND) return false;

    unsigned char *slot = icm_slot_at(m, i);
    unsigned char *k = slot + m->key_off;
    if (key_out && m->key_size) memcpy(key_out, k, m->key_size);
    if (val_out && m->val_size) memcpy(val_out, k + m->val_off, m->val_size);

    if (m->index) icm_index_erase(m, ipos);
    icm_slot_set_tag(slot, 0);
    m->len--;

    if (m->len == 0) {
        m->head = 0;
        m->used = 0;
        return true;
    }
    /* At least one live slot remains in [head, used), so these loops stop. */
    if (i + 1 == m->used) {
        do {
            m->used--;
        } while (icm_slot_tag(icm_slot_at(m, m->used - 1)) == 0);
    } else if (i == m->head) {
        do {
            m->head++;
        } while (icm_slot_tag(icm_slot_at(m, m->head)) == 0);
    }
    size_t tombs = m->used - m->len;
    if (tombs > m->len && tombs >= IC_MAP_COMPACT_MIN) icm_compact(m, true);
    return true;
}

static void icm_drop_all(ic_map *m, ic_map_drop_fn drop, void *ctx) {
    if (!drop) return;
    for (size_t i = m->head; i < m->used; i++) {
        unsigned char *slot = icm_slot_at(m, i);
        if (icm_slot_tag(slot) != 0) {
            unsigned char *k = slot + m->key_off;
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
                uint64_t tag = icm_slot_tag(icm_slot_at(m, i));
                if (tag != 0) m->index[icm_index_pos_of(m, (uint32_t)tag, i)] = 0;
            }
        } else {
            memset(m->index, 0, cells * sizeof(uint64_t));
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
    m->index = NULL;
    m->len = 0;
    m->used = 0;
    m->head = 0;
    m->cap = 0;
    m->index_mask = 0;
}

void ic_map_clone(ic_map *dst, const ic_map *src, ic_map_clone_fn clone_key,
                  ic_map_clone_fn clone_val, void *ctx) {
    *dst = *src;
    dst->entries = NULL;
    dst->index = NULL;
    dst->len = 0;
    dst->used = 0;
    dst->head = 0;
    dst->cap = 0;
    dst->index_mask = 0;
    if (src->len == 0) return;

    icm_set_capacity(dst, src->len);
    for (size_t i = src->head; i < src->used; i++) {
        const unsigned char *s = icm_slot_at(src, i);
        uint64_t tag = icm_slot_tag(s);
        if (tag == 0) continue;
        unsigned char *d = icm_slot_at(dst, dst->used);
        const unsigned char *sk = s + src->key_off;
        unsigned char *dk = d + dst->key_off;
        icm_slot_set_tag(d, tag);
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
