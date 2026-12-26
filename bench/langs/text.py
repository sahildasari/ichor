# Same text and the same passes as ../text.ic.
def main():
    mask = (1 << 64) - 1
    s = 7
    parts = []
    for i in range(400_000):
        s = (s * 6364136223846793005 + 1442695040888963407) & mask
        parts.append(f"{i},item{s >> 50},{s >> 40}\n")
    text = "".join(parts)
    total = longest = sevens = 0
    for _ in range(5):
        for line in text.splitlines():
            fields = line.split(",")
            total += int(fields[2])
            longest = max(longest, len(fields[1]))
        sevens += text.count("7")
    print(len(text))
    print(total)
    print(longest)
    print(sevens)

main()
