# Same word stream as ../word_count.ic, counted in Hash.
WORDS = 3_000_000
VOCAB = 200_000
MASK = (1 << 64) - 1

counts = Hash.new(0)
state = 2463534242
i = 0
while i < WORDS
  state = (state * 6364136223846793005 + 1442695040888963407) & MASK
  x = (state >> 33) % VOCAB
  k = x * x / VOCAB
  word = String.new
  loop do
    word << (97 + k % 26)
    k /= 26
    break if k == 0
  end
  counts[word] += 1
  i += 1
end
puts counts.size, counts.values.max, counts.values.sum { |c| c * c }
