# Same word stream as ../word_count.ic, counted in dict.
def main():
    words, vocab, mask = 3_000_000, 200_000, (1 << 64) - 1
    letters = "abcdefghijklmnopqrstuvwxyz"
    counts = {}
    state = 2463534242
    for _ in range(words):
        state = (state * 6364136223846793005 + 1442695040888963407) & mask
        x = (state >> 33) % vocab
        k = x * x // vocab
        word = ""
        while True:
            word += letters[k % 26]
            k //= 26
            if k == 0:
                break
        counts[word] = counts.get(word, 0) + 1
    print(len(counts))
    print(max(counts.values()))
    print(sum(c * c for c in counts.values()))

main()
