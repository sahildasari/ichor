# Same trees as ../binary_trees.ic. A node is a two-element array.
def build(d)
  d == 0 ? [nil, nil] : [build(d - 1), build(d - 1)]
end

def count(t)
  left, right = t
  left ? 1 + count(left) + count(right) : 1
end

lo, hi = 4, 16
puts "#{hi + 1} #{count(build(hi + 1))}"
long_lived = build(hi)
lo.step(hi, 2) do |depth|
  iterations = 1 << (hi - depth + lo)
  total = 0
  iterations.times { total += count(build(depth)) }
  puts "#{iterations} #{depth} #{total}"
end
puts "#{hi} #{count(long_lived)}"
