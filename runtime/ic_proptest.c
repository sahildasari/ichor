/* See ic_proptest.h. */
#include "ic_proptest.h"

#include <inttypes.h>
#include <stdio.h>
#include <stdlib.h>

static bool ic_pt_has_seed = false;
static uint64_t ic_pt_seed = 0;
static uint32_t ic_pt_cases = 0; /* 0: the default */

/* the property being run */
typedef struct {
  ic_pt_body body;
  ic_tape *tape;
  bool reporting;
  ic_str args;    /* "  x = 1\n" lines of the minimal case */
  ic_str failure; /* what the last failing case reported */
} ic_pt_run;

static ic_pt_run *ic_pt_current = 0;

void ic_pt_args(int argc, char **argv) {
  for (int i = 1; i + 1 < argc; i++) {
    if (strcmp(argv[i], "--seed") == 0) {
      ic_pt_seed = strtoull(argv[++i], 0, 10);
      ic_pt_has_seed = true;
    } else if (strcmp(argv[i], "--cases") == 0) {
      ic_pt_cases = (uint32_t)strtoul(argv[++i], 0, 10);
    } else if (strcmp(argv[i], "-k") == 0) {
      i++;
    }
  }
}

static void ic_pt_append(ic_str *s, const char *text) { ic_str_push_bytes(s, text, (uint64_t)strlen(text)); }

static void ic_pt_invoke(void *ctx) {
  ic_pt_run *run = ctx;
  run->body(run->tape);
}

static int ic_pt_case(ic_tape *t, void *ctx) {
  ic_pt_run *run = ctx;
  run->tape = t;
  uint64_t mark = ic_test_output_length();
  bool returned = ic_test_trap(ic_pt_invoke, run);
  bool discarded = ic_tape_discarded(t);
  /* only the output of the reported case is shown */
  if (!run->reporting) ic_test_output_truncate(mark);
  if (discarded) return IC_PROP_DISCARD;
  if (returned) return IC_PROP_PASS;
  run->failure.len = 0;
  ic_str_push(&run->failure, ic_test_failure());
  return IC_PROP_FAIL;
}

void ic_pt_check(const char *name, ic_pt_body body) {
  ic_pt_run run = {body, 0, false, {0, 0, 0}, {0, 0, 0}};
  ic_pt_run *outer = ic_pt_current;
  ic_pt_current = &run;

  ic_prop_config cfg;
  memset(&cfg, 0, sizeof cfg);
  cfg.seed = ic_pt_has_seed ? ic_pt_seed : ic_tape_seed_from_str(name, strlen(name));
  cfg.cases = ic_pt_cases;

  ic_prop_result r;
  ic_prop_outcome outcome = ic_prop_run(&cfg, ic_pt_case, &run, &r);
  if (outcome == IC_PROP_OK) {
    ic_prop_result_free(&r);
    ic_str_drop(&run.args);
    ic_str_drop(&run.failure);
    ic_pt_current = outer;
    return;
  }

  ic_str report = {0, 0, 0};
  char line[256];
  if (outcome == IC_PROP_GAVE_UP) {
    snprintf(line, sizeof line,
             "gave up: `assume` discarded %" PRIu32 " cases while only %" PRIu32 " passed\n",
             r.discards, r.cases_passed);
    ic_pt_append(&report, line);
  } else {
    run.reporting = true;
    int again = ic_prop_replay(&r, ic_pt_case, &run);
    snprintf(line, sizeof line, "property failed after %" PRIu32 " passing case%s (shrunk in %" PRIu32 " step%s)\n",
             r.cases_passed, r.cases_passed == 1 ? "" : "s", r.shrink_steps, r.shrink_steps == 1 ? "" : "s");
    ic_pt_append(&report, line);
    if (r.flaky || again != IC_PROP_FAIL)
      ic_pt_append(&report, "warning: the failure does not reproduce, the property is not deterministic\n");
    ic_str_push(&report, run.args);
    ic_str_push(&report, run.failure);
    if (report.len && report.ptr[report.len - 1] != '\n') ic_pt_append(&report, "\n");
  }
  snprintf(line, sizeof line, "seed: %" PRIu64 " (replay with `--seed %" PRIu64, r.seed, r.seed);
  ic_pt_append(&report, line);
  if (ic_pt_cases != 0) {
    snprintf(line, sizeof line, " --cases %" PRIu32, ic_pt_cases);
    ic_pt_append(&report, line);
  }
  ic_pt_append(&report, "`)\n");

  ic_prop_result_free(&r);
  ic_str_drop(&run.args);
  ic_str_drop(&run.failure);
  ic_pt_current = outer;
  ic_test_fail_report(report);
}

bool ic_pt_reporting(void) { return ic_pt_current != 0 && ic_pt_current->reporting; }

void ic_pt_arg(const char *name, ic_str shown) {
  ic_str *args = &ic_pt_current->args;
  ic_pt_append(args, "  ");
  ic_pt_append(args, name);
  ic_pt_append(args, " = ");
  ic_str_push(args, shown);
  ic_pt_append(args, "\n");
  ic_str_drop(&shown);
}

void ic_pt_discard(void) { ic_tape_discard(ic_pt_current->tape); }

int64_t ic_pt_range_i64(int64_t lo, int64_t hi, bool inclusive, const char *loc) {
  if (inclusive ? lo > hi : lo >= hi) ic_panic("the range of a property parameter is empty", loc);
  return inclusive ? hi : hi - 1;
}

uint64_t ic_pt_range_u64(uint64_t lo, uint64_t hi, bool inclusive, const char *loc) {
  if (inclusive ? lo > hi : lo >= hi) ic_panic("the range of a property parameter is empty", loc);
  return inclusive ? hi : hi - 1;
}

/* ------------------------------------------------------------------ quoting */

static void ic_pt_escape(ic_str *out, uint32_t c, char quote) {
  char buf[16];
  if (c == (uint32_t)quote || c == '\\') {
    snprintf(buf, sizeof buf, "\\%c", (char)c);
  } else if (c == '\n') {
    snprintf(buf, sizeof buf, "\\n");
  } else if (c == '\t') {
    snprintf(buf, sizeof buf, "\\t");
  } else if (c == '\r') {
    snprintf(buf, sizeof buf, "\\r");
  } else if (c == 0) {
    snprintf(buf, sizeof buf, "\\0");
  } else if (c < 0x20 || (c >= 0x7f && c < 0xa0) || (c >= 0x300 && c < 0x370) || (c >= 0x200b && c <= 0x200f) ||
             c == 0xfeff) {
    /* control, combining and invisible characters */
    snprintf(buf, sizeof buf, "\\u{%" PRIx32 "}", c);
  } else {
    ic_str_push_char(out, c);
    return;
  }
  ic_pt_append(out, buf);
}

void ic_pt_show_char(ic_str *out, uint32_t c) {
  ic_pt_append(out, "'");
  ic_pt_escape(out, c, '\'');
  ic_pt_append(out, "'");
}

void ic_pt_show_str(ic_str *out, ic_str v) {
  ic_pt_append(out, "\"");
  for (uint64_t i = 0; i < v.len;) {
    /* a `str` is valid UTF-8 */
    uint8_t b = v.ptr[i];
    int n = b < 0x80 ? 1 : b < 0xe0 ? 2 : b < 0xf0 ? 3 : 4;
    uint32_t c = n == 1 ? b : (uint32_t)(b & (0xff >> (n + 1)));
    for (int k = 1; k < n && i + (uint64_t)k < v.len; k++) c = (c << 6) | (v.ptr[i + (uint64_t)k] & 0x3f);
    ic_pt_escape(out, c, '"');
    i += (uint64_t)n;
  }
  ic_pt_append(out, "\"");
}
