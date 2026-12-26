# Same arithmetic as ../spectral_norm.ic.
def a(i, j) = 1.0 / ((i + j) * (i + j + 1) / 2 + i + 1)

def mul_av(u, out)
  n = u.length
  i = 0
  while i < n
    sum = 0.0
    j = 0
    while j < n
      sum += a(i, j) * u[j]
      j += 1
    end
    out[i] = sum
    i += 1
  end
end

def mul_atv(u, out)
  n = u.length
  i = 0
  while i < n
    sum = 0.0
    j = 0
    while j < n
      sum += a(j, i) * u[j]
      j += 1
    end
    out[i] = sum
    i += 1
  end
end

n = 2000
u, v, tmp = Array.new(n, 1.0), Array.new(n, 0.0), Array.new(n, 0.0)
10.times do
  mul_av(u, tmp); mul_atv(tmp, v)
  mul_av(v, tmp); mul_atv(tmp, u)
end
vbv = vv = 0.0
n.times { |i| vbv += u[i] * v[i]; vv += v[i] * v[i] }
puts (Math.sqrt(vbv / vv) * 1e9).floor
