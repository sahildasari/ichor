/*
 * A stable sort for one element type. This file is a template: it is included once per type
 * and order, with
 *
 *   IC_SORT_T             the element type
 *   IC_SORT_FN(part)      the names of the functions to define: IC_SORT_FN(list) is the result,
 *                         void f(ic_list *l, IC_SORT_CTX ctx)
 *   IC_SORT_CTX           the type of what the order needs besides the elements
 *   IC_SORT_LESS(a, b)    is *a before *b? (a, b: const IC_SORT_T *; `ctx` is in scope)
 *
 * Random data goes through a quicksort whose partition step writes both sides to scratch memory
 * without a branch that depends on the data, and keeps equal elements in their order. Data that
 * is mostly in order already, and partitions that keep coming out lopsided, are merge sorted.
 *
 * The order may be a function of the program that contradicts itself. The result is then in no
 * particular order, but it always holds each element exactly once: elements can own memory.
 */
#ifndef IC_SORT_H
#define IC_SORT_H
#define IC_SORT_SMALL 32
#define IC_SORT_RUN 8
/* 0 or 1, in a form gcc knows nothing about. It would turn the arithmetic below back into a
 * branch, and which way these go is what the processor cannot predict. */
static inline size_t ic_sort_bit(bool yes) {
  size_t bit = yes;
#if defined(__GNUC__)
  __asm__("" : "+r"(bit));
#endif
  return bit;
}
/* yes ? a : b */
static inline const void *ic_sort_pick(size_t yes, const void *a, const void *b) {
  return (const void *)((uintptr_t)b ^ (((uintptr_t)a ^ (uintptr_t)b) & (0 - (uintptr_t)yes)));
}
#endif

/* Four elements from v to d. Every combination of answers gives a permutation. */
static inline void IC_SORT_FN(four)(const IC_SORT_T *v, IC_SORT_T *d, IC_SORT_CTX ctx) {
  (void)ctx;
  size_t c1 = ic_sort_bit(IC_SORT_LESS(&v[1], &v[0])), c2 = ic_sort_bit(IC_SORT_LESS(&v[3], &v[2]));
  const IC_SORT_T *a = &v[c1], *b = &v[!c1], *c = &v[2 + c2], *e = &v[2 + !c2];
  size_t c3 = ic_sort_bit(IC_SORT_LESS(c, a)), c4 = ic_sort_bit(IC_SORT_LESS(e, b));
  const IC_SORT_T *first = ic_sort_pick(c3, c, a), *last = ic_sort_pick(c4, b, e);
  const IC_SORT_T *x = ic_sort_pick(c3, a, ic_sort_pick(c4, c, b)), *y = ic_sort_pick(c4, e, ic_sort_pick(c3, b, c));
  size_t c5 = ic_sort_bit(IC_SORT_LESS(y, x));
  d[0] = *first;
  d[1] = *(const IC_SORT_T *)ic_sort_pick(c5, y, x);
  d[2] = *(const IC_SORT_T *)ic_sort_pick(c5, x, y);
  d[3] = *last;
}

/* Merges the sorted v[0, n/2) and v[n/2, n) into d, from both ends at once. */
static inline void IC_SORT_FN(halves)(const IC_SORT_T *v, size_t n, IC_SORT_T *d, IC_SORT_CTX ctx) {
  (void)ctx;
  size_t half = n / 2;
  const IC_SORT_T *l = v, *r = v + half, *le = v + half, *re = v + n; /* le, re: one past the last */
  for (size_t i = 0; i < half; i++) {
    size_t right = ic_sort_bit(IC_SORT_LESS(r, l));
    d[i] = *(const IC_SORT_T *)ic_sort_pick(right, r, l);
    r += right;
    l += !right;
    size_t left = ic_sort_bit(IC_SORT_LESS(re - 1, le - 1));
    d[n - 1 - i] = *(const IC_SORT_T *)ic_sort_pick(left, le - 1, re - 1);
    le -= left;
    re -= !left;
  }
  if (n % 2) {
    bool right = l >= le;
    d[half] = *(right ? r : l);
    r += right;
    l += !right;
  }
  /* the ends do not meet when the order contradicts itself: take the elements as they were */
  if (l != le || r != re) memcpy(d, v, n * sizeof(IC_SORT_T));
}

/* v[0, sorted) is in order; adds the rest one by one. */
static inline void IC_SORT_FN(insert)(IC_SORT_T *v, size_t sorted, size_t n, IC_SORT_CTX ctx) {
  (void)ctx;
  for (size_t i = sorted; i < n; i++) {
    IC_SORT_T x = v[i];
    size_t j = i;
    for (; j > 0 && IC_SORT_LESS(&x, &v[j - 1]); j--) v[j] = v[j - 1];
    v[j] = x;
  }
}

/* At most IC_SORT_SMALL elements; s has room for as many. */
static void IC_SORT_FN(small)(IC_SORT_T *v, size_t n, IC_SORT_T *s, IC_SORT_CTX ctx) {
  if (n < 8) {
    if (n > 1) IC_SORT_FN(insert)(v, 1, n, ctx);
    return;
  }
  size_t half = n / 2;
  for (int side = 0; side < 2; side++) {
    IC_SORT_T *from = side ? v + half : v, *to = side ? s + half : s;
    size_t len = side ? n - half : half, done;
    if (len >= 8) {
      IC_SORT_T t[8];
      IC_SORT_FN(four)(from, t, ctx);
      IC_SORT_FN(four)(from + 4, t + 4, ctx);
      IC_SORT_FN(halves)(t, 8, to, ctx);
      done = 8;
    } else {
      IC_SORT_FN(four)(from, to, ctx);
      done = 4;
    }
    memcpy(to + done, from + done, (len - done) * sizeof(IC_SORT_T));
    IC_SORT_FN(insert)(to, done, len, ctx);
  }
  IC_SORT_FN(halves)(s, n, v, ctx);
}

static void IC_SORT_FN(merge)(IC_SORT_T *v, size_t n, IC_SORT_T *s, IC_SORT_CTX ctx) {
  for (size_t lo = 0; lo < n; lo += IC_SORT_RUN) IC_SORT_FN(insert)(v + lo, 1, n - lo < IC_SORT_RUN ? n - lo : IC_SORT_RUN, ctx);
  IC_SORT_T *src = v, *dst = s;
  for (size_t width = IC_SORT_RUN; width < n; width *= 2) {
    for (size_t lo = 0; lo < n;) {
      size_t mid = n - lo < width ? n : lo + width, hi = n - mid < width ? n : mid + width;
      const IC_SORT_T *a = src + lo, *a_end = src + mid, *b = a_end, *b_end = src + hi;
      IC_SORT_T *out = dst + lo;
      if (b < b_end && IC_SORT_LESS(b, b - 1)) { /* else the two runs are in order already */
        while (a < a_end && b < b_end) {
          size_t right = ic_sort_bit(IC_SORT_LESS(b, a)); /* only when strictly smaller: equal elements keep their order */
          *out++ = *(const IC_SORT_T *)ic_sort_pick(right, b, a);
          b += right;
          a += !right;
        }
      }
      memcpy(out, a, (size_t)(a_end - a) * sizeof(IC_SORT_T));
      out += a_end - a;
      memcpy(out, b, (size_t)(b_end - b) * sizeof(IC_SORT_T));
      lo = hi;
    }
    IC_SORT_T *t = src;
    src = dst;
    dst = t;
  }
  if (src != v) memcpy(v, src, n * sizeof(IC_SORT_T));
}

/*
 * Moves the elements before the pivot (`equal`: those not after it) to the front of v and
 * returns their number; both sides keep their order.
 */
static inline size_t IC_SORT_FN(split)(IC_SORT_T *v, size_t n, IC_SORT_T *s, const IC_SORT_T *pivot, bool equal,
                                       IC_SORT_CTX ctx) {
  (void)ctx;
  size_t front = 0;
  /* the other side fills s from its end: its next place is s[front + (n - 1 - i)] */
  for (size_t i = 0; i < n; i++) {
    size_t to_front = ic_sort_bit(equal ? !IC_SORT_LESS(pivot, &v[i]) : IC_SORT_LESS(&v[i], pivot));
    s[front + ((n - 1 - i) & (to_front - 1))] = v[i];
    front += to_front;
  }
  memcpy(v, s, front * sizeof(IC_SORT_T));
  for (size_t i = 0; i < n - front; i++) v[front + i] = s[n - 1 - i];
  return front;
}

static inline const IC_SORT_T *IC_SORT_FN(median)(const IC_SORT_T *a, const IC_SORT_T *b, const IC_SORT_T *c,
                                                  IC_SORT_CTX ctx) {
  (void)ctx;
  bool ab = IC_SORT_LESS(b, a), ac = IC_SORT_LESS(c, a);
  if (ab != ac) return a;
  bool bc = IC_SORT_LESS(c, b);
  return bc == ab ? b : c;
}

/* `below`: an earlier pivot that no element of v is smaller than, or NULL. */
static void IC_SORT_FN(quick)(IC_SORT_T *v, size_t n, IC_SORT_T *s, int limit, const IC_SORT_T *below, IC_SORT_CTX ctx) {
  while (n > IC_SORT_SMALL) {
    if (limit-- == 0) {
      IC_SORT_FN(merge)(v, n, s, ctx);
      return;
    }
    size_t e = n / 8;
    const IC_SORT_T *m;
    if (n < 128) {
      m = IC_SORT_FN(median)(v + e, v + 4 * e, v + 7 * e, ctx);
    } else {
      size_t g = e / 3;
      m = IC_SORT_FN(median)(IC_SORT_FN(median)(v + g, v + e, v + 2 * e, ctx),
                             IC_SORT_FN(median)(v + 4 * e - g, v + 4 * e, v + 4 * e + g, ctx),
                             IC_SORT_FN(median)(v + 6 * e, v + 7 * e, v + 8 * e - g, ctx), ctx);
    }
    IC_SORT_T pivot = *m;
    size_t front = 0;
    if (below == NULL || IC_SORT_LESS(below, &pivot)) front = IC_SORT_FN(split)(v, n, s, &pivot, false, ctx);
    if (front == 0) { /* nothing is smaller: all elements equal to the pivot are in place now */
      front = IC_SORT_FN(split)(v, n, s, &pivot, true, ctx);
      v += front;
      n -= front;
      below = NULL;
      continue;
    }
    IC_SORT_FN(quick)(v + front, n - front, s, limit, &pivot, ctx);
    n = front;
  }
  IC_SORT_FN(small)(v, n, s, ctx);
}

static void IC_SORT_FN(list)(ic_list *l, IC_SORT_CTX ctx) {
  size_t n = (size_t)l->len;
  IC_SORT_T *v = l->ptr;
  if (n < 2) return;
  /* How often does the order go down? Stops early when the elements are clearly shuffled. */
  size_t down = 0, i = 1;
  for (; i < n && down <= 4 + i / 16; i++) down += IC_SORT_LESS(&v[i], &v[i - 1]);
  if (i == n && down == 0) return;
  if (i == n && down == n - 1) { /* strictly descending, so nothing is equal */
    for (size_t a = 0, b = n - 1; a < b; a++, b--) {
      IC_SORT_T t = v[a];
      v[a] = v[b];
      v[b] = t;
    }
    return;
  }
  if (n <= 16) {
    IC_SORT_FN(insert)(v, 1, n, ctx);
    return;
  }
  IC_SORT_T *s = ic_alloc((uint64_t)n * sizeof(IC_SORT_T));
  if (i == n && n > IC_SORT_SMALL) {
    IC_SORT_FN(merge)(v, n, s, ctx);
  } else {
    int limit = 2;
    for (size_t k = n; k > 1; k /= 2) limit += 2;
    IC_SORT_FN(quick)(v, n, s, limit, NULL, ctx);
  }
  ic_free(s);
}

#undef IC_SORT_T
#undef IC_SORT_FN
#undef IC_SORT_CTX
#undef IC_SORT_LESS
