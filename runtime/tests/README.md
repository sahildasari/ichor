# Runtime C tests

Each test is a standalone C program. Run the commands from the repository root; binaries go to /tmp.

## ic_task — structured concurrency (groups, gather/first, sleep, channels, mutex cell, atomics)

Thread sanitizer, then address + undefined-behaviour sanitizer (each run takes about 5 s, 3 s of it the stress test; `IC_STRESS_MS=20000` lengthens that, and an optional argument runs only the tests whose name contains it):

    gcc -std=c11 -Wall -Wextra -O1 -g -pthread -fsanitize=thread runtime/ic_task.c runtime/tests/test_task.c -o /tmp/ic_test_task_tsan && setarch -R /tmp/ic_test_task_tsan
    gcc -std=c11 -Wall -Wextra -O1 -g -pthread -fsanitize=address,undefined -fno-sanitize-recover=undefined runtime/ic_task.c runtime/tests/test_task.c -o /tmp/ic_test_task_asan && /tmp/ic_test_task_asan

`setarch -R` (address-space randomisation off) is needed for the thread-sanitizer binary only: gcc 13's libtsan aborts at start-up on this kernel otherwise ("unexpected memory mapping"), even for an empty program.

## ic_map — SipHash-1-3 hasher and the insertion-ordered hash map behind `Map` / `Set`

Address + undefined-behaviour sanitizer: the full suite (about 4 s; an optional numeric argument reseeds the randomised differential tests), then the build-hook tests, which include `ic_map.c` themselves and so are compiled without it:

    gcc -std=c11 -Wall -Wextra -O1 -g -pthread -fsanitize=address,undefined -fno-sanitize-recover=undefined runtime/ic_map.c runtime/tests/test_ic_map.c -o /tmp/ic_test_map_asan && /tmp/ic_test_map_asan
    gcc -std=c11 -Wall -Wextra -O1 -g -pthread -fsanitize=address,undefined -fno-sanitize-recover=undefined runtime/tests/test_ic_map_hooks.c -o /tmp/ic_test_map_hooks && /tmp/ic_test_map_hooks

Thread sanitizer, for the part that involves threads (creation of the per-process hash key, one map per thread); drop `--threads` to run everything under it (about 25 s):

    gcc -std=c11 -Wall -Wextra -O1 -g -pthread -fsanitize=thread runtime/ic_map.c runtime/tests/test_ic_map.c -o /tmp/ic_test_map_tsan && setarch -R /tmp/ic_test_map_tsan --threads

## ic_tape — choice tapes, shrinking and the driver behind `prop` tests

Address + undefined-behaviour sanitizer: the suite against the public API (about 4 s, 1 s of it a test that lets a generator run until the "does not terminate" panic; `IC_TAPE_TEST_SKIP_SLOW=1` skips that one, `IC_TAPE_TEST_VERBOSE=1` prints how many test calls shrinking needed), then the white-box and build-hook tests, which include `ic_tape.c` themselves and so are compiled without it:

    gcc -std=c11 -Wall -Wextra -O1 -g -pthread -fsanitize=address,undefined -fno-sanitize-recover=undefined runtime/ic_tape.c runtime/tests/test_tape.c -o /tmp/ic_test_tape_asan && /tmp/ic_test_tape_asan
    gcc -std=c11 -Wall -Wextra -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=undefined runtime/tests/test_tape_internal.c -o /tmp/ic_test_tape_internal && /tmp/ic_test_tape_internal

Thread sanitizer (about 8 s). `ic_tape` starts no threads and has no shared state; the suite checks exactly that, by running property tests on eight threads at once and comparing with the same runs done one after another:

    gcc -std=c11 -Wall -Wextra -O1 -g -pthread -fsanitize=thread runtime/ic_tape.c runtime/tests/test_tape.c -o /tmp/ic_test_tape_tsan && setarch -R /tmp/ic_test_tape_tsan
