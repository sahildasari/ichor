// Same arithmetic in the same order as ../nbody.ic.
#include <cmath>
#include <cstdio>
#include <vector>

constexpr double PI = 3.141592653589793, SOLAR = 4.0 * PI * PI, DAYS = 365.24;
struct Body { double x, y, z, vx, vy, vz, mass; };

static Body planet(double x, double y, double z, double vx, double vy, double vz, double m) {
    return {x, y, z, vx * DAYS, vy * DAYS, vz * DAYS, m * SOLAR};
}
static double energy(const std::vector<Body> &b) {
    double e = 0;
    for (size_t i = 0; i < b.size(); i++) {
        e += 0.5 * b[i].mass * (b[i].vx * b[i].vx + b[i].vy * b[i].vy + b[i].vz * b[i].vz);
        for (size_t j = i + 1; j < b.size(); j++) {
            double dx = b[i].x - b[j].x, dy = b[i].y - b[j].y, dz = b[i].z - b[j].z;
            e -= b[i].mass * b[j].mass / std::sqrt(dx * dx + dy * dy + dz * dz);
        }
    }
    return e;
}
static void advance(std::vector<Body> &b, double dt) {
    for (size_t i = 0; i < b.size(); i++)
        for (size_t j = i + 1; j < b.size(); j++) {
            double dx = b[i].x - b[j].x, dy = b[i].y - b[j].y, dz = b[i].z - b[j].z;
            double d2 = dx * dx + dy * dy + dz * dz, mag = dt / (d2 * std::sqrt(d2));
            double mi = b[i].mass, mj = b[j].mass;
            b[i].vx -= dx * mj * mag; b[i].vy -= dy * mj * mag; b[i].vz -= dz * mj * mag;
            b[j].vx += dx * mi * mag; b[j].vy += dy * mi * mag; b[j].vz += dz * mi * mag;
        }
    for (auto &p : b) { p.x += dt * p.vx; p.y += dt * p.vy; p.z += dt * p.vz; }
}
int main() {
    std::vector<Body> b{
        {0, 0, 0, 0, 0, 0, SOLAR},
        planet(4.84143144246472090e+00, -1.16032004402742839e+00, -1.03622044471123109e-01, 1.66007664274403694e-03, 7.69901118419740425e-03, -6.90460016972063023e-05, 9.54791938424326609e-04),
        planet(8.34336671824457987e+00, 4.12479856412430479e+00, -4.03523417114321381e-01, -2.76742510726862411e-03, 4.99852801234917238e-03, 2.30417297573763929e-05, 2.85885980666130812e-04),
        planet(1.28943695621391310e+01, -1.51111514016986312e+01, -2.23307578892655734e-01, 2.96460137564761618e-03, 2.37847173959480950e-03, -2.96589568540237556e-05, 4.36624404335156298e-05),
        planet(1.53796971148509165e+01, -2.59193146099879641e+01, 1.79258772950371181e-01, 2.68067772490389322e-03, 1.62824170038242295e-03, -9.51592254519715870e-05, 5.15138902046611451e-05),
    };
    double px = 0, py = 0, pz = 0;
    for (auto &p : b) { px += p.vx * p.mass; py += p.vy * p.mass; pz += p.vz * p.mass; }
    b[0].vx = -px / SOLAR; b[0].vy = -py / SOLAR; b[0].vz = -pz / SOLAR;
    printf("%lld\n", (long long)std::floor(energy(b) * 1e9));
    for (int s = 0; s < 5000000; s++) advance(b, 0.01);
    printf("%lld\n", (long long)std::floor(energy(b) * 1e9));
}
