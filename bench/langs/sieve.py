# Same sieve as ../sieve.ic, written with plain loops.
LIMIT = 10_000_000

def sieve():
    composite = bytearray(LIMIT + 1)
    count = total = 0
    for i in range(2, LIMIT + 1):
        if not composite[i]:
            count += 1
            total += i
            for j in range(i * i, LIMIT + 1, i):
                composite[j] = 1
    return count, total

def main():
    rounds = 0
    for _ in range(10):
        count, total = sieve()
        rounds += 1
    print(count)
    print(total)
    print(rounds)

main()
