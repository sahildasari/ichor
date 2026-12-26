# Same sieve as ../sieve.ic, written with plain loops.
LIMIT = 10_000_000

def sieve
  composite = Array.new(LIMIT + 1, false)
  count = sum = 0
  i = 2
  while i <= LIMIT
    unless composite[i]
      count += 1
      sum += i
      j = i * i
      while j <= LIMIT
        composite[j] = true
        j += i
      end
    end
    i += 1
  end
  [count, sum]
end

rounds = 0
count = sum = 0
10.times { count, sum = sieve; rounds += 1 }
puts count, sum, rounds
