# Same arithmetic in the same order as ../nbody.ic.
PI = 3.141592653589793
SOLAR = 4.0 * PI * PI
DAYS = 365.24

class Body
  attr_accessor :x, :y, :z, :vx, :vy, :vz, :mass
  def initialize(x, y, z, vx, vy, vz, m)
    @x, @y, @z = x, y, z
    @vx, @vy, @vz = vx * DAYS, vy * DAYS, vz * DAYS
    @mass = m * SOLAR
  end
end

def energy(b)
  e = 0.0
  b.each_with_index do |p, i|
    e += 0.5 * p.mass * (p.vx * p.vx + p.vy * p.vy + p.vz * p.vz)
    b[i + 1..].each do |q|
      dx, dy, dz = p.x - q.x, p.y - q.y, p.z - q.z
      e -= p.mass * q.mass / Math.sqrt(dx * dx + dy * dy + dz * dz)
    end
  end
  e
end

def advance(b, pairs, dt)
  pairs.each do |p, q|
    dx = p.x - q.x
    dy = p.y - q.y
    dz = p.z - q.z
    d2 = dx * dx + dy * dy + dz * dz
    mag = dt / (d2 * Math.sqrt(d2))
    mi = p.mass
    mj = q.mass
    p.vx -= dx * mj * mag
    p.vy -= dy * mj * mag
    p.vz -= dz * mj * mag
    q.vx += dx * mi * mag
    q.vy += dy * mi * mag
    q.vz += dz * mi * mag
  end
  b.each do |p|
    p.x += dt * p.vx
    p.y += dt * p.vy
    p.z += dt * p.vz
  end
end

b = [
  Body.new(0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0),
  Body.new(4.84143144246472090e+00, -1.16032004402742839e+00, -1.03622044471123109e-01, 1.66007664274403694e-03, 7.69901118419740425e-03, -6.90460016972063023e-05, 9.54791938424326609e-04),
  Body.new(8.34336671824457987e+00, 4.12479856412430479e+00, -4.03523417114321381e-01, -2.76742510726862411e-03, 4.99852801234917238e-03, 2.30417297573763929e-05, 2.85885980666130812e-04),
  Body.new(1.28943695621391310e+01, -1.51111514016986312e+01, -2.23307578892655734e-01, 2.96460137564761618e-03, 2.37847173959480950e-03, -2.96589568540237556e-05, 4.36624404335156298e-05),
  Body.new(1.53796971148509165e+01, -2.59193146099879641e+01, 1.79258772950371181e-01, 2.68067772490389322e-03, 1.62824170038242295e-03, -9.51592254519715870e-05, 5.15138902046611451e-05),
]
px = py = pz = 0.0
b.each { |p| px += p.vx * p.mass; py += p.vy * p.mass; pz += p.vz * p.mass }
b[0].vx, b[0].vy, b[0].vz = -px / SOLAR, -py / SOLAR, -pz / SOLAR
pairs = b.combination(2).to_a
puts (energy(b) * 1e9).floor
5_000_000.times { advance(b, pairs, 0.01) }
puts (energy(b) * 1e9).floor
