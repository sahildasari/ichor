# Runtime C tests

Each test is a standalone C program. Run the commands from the repository root; binaries go to /tmp.

## ic_task — structured concurrency (groups, gather/first, sleep, channels, mutex cell, atomics)

Thread sanitizer, then address + undefined-behaviour sanitizer (each run takes about 5 s, 3 s of it the stress test; `IC_STRESS_MS=20000` lengthens that, and an optional argument runs only the tests whose name contains it):

    gcc -std=c11 -Wall -Wextra -O1 -g -pthread -fsanitize=thread runtime/ic_task.c runtime/tests/test_task.c -o /tmp/ic_test_task_tsan && setarch -R /tmp/ic_test_task_tsan
    gcc -std=c11 -Wall -Wextra -O1 -g -pthread -fsanitize=address,undefined -fno-sanitize-recover=undefined runtime/ic_task.c runtime/tests/test_task.c -o /tmp/ic_test_task_asan && /tmp/ic_test_task_asan

`setarch -R` (address-space randomisation off) is needed for the thread-sanitizer binary only: gcc 13's libtsan aborts at start-up on this kernel otherwise ("unexpected memory mapping"), even for an empty program.
