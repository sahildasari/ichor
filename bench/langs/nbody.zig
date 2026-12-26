// Same arithmetic in the same order as ../nbody.ic.
const std = @import("std");
const solar = 4.0 * std.math.pi * std.math.pi;
const days = 365.24;
const Body = struct { x: f64, y: f64, z: f64, vx: f64, vy: f64, vz: f64, mass: f64 };

fn planet(x: f64, y: f64, z: f64, vx: f64, vy: f64, vz: f64, m: f64) Body {
    return .{ .x = x, .y = y, .z = z, .vx = vx * days, .vy = vy * days, .vz = vz * days, .mass = m * solar };
}
fn energy(b: *const [5]Body) f64 {
    var e: f64 = 0;
    for (b, 0..) |*p, i| {
        e += 0.5 * p.mass * (p.vx * p.vx + p.vy * p.vy + p.vz * p.vz);
        for (b[i + 1 ..]) |*q| {
            const dx = p.x - q.x;
            const dy = p.y - q.y;
            const dz = p.z - q.z;
            e -= p.mass * q.mass / @sqrt(dx * dx + dy * dy + dz * dz);
        }
    }
    return e;
}
fn advance(b: *[5]Body, dt: f64) void {
    for (b, 0..) |*p, i| {
        for (b[i + 1 ..]) |*q| {
            const dx = p.x - q.x;
            const dy = p.y - q.y;
            const dz = p.z - q.z;
            const d2 = dx * dx + dy * dy + dz * dz;
            const mag = dt / (d2 * @sqrt(d2));
            const mi = p.mass;
            const mj = q.mass;
            p.vx -= dx * mj * mag;
            p.vy -= dy * mj * mag;
            p.vz -= dz * mj * mag;
            q.vx += dx * mi * mag;
            q.vy += dy * mi * mag;
            q.vz += dz * mi * mag;
        }
    }
    for (b) |*p| {
        p.x += dt * p.vx;
        p.y += dt * p.vy;
        p.z += dt * p.vz;
    }
}

pub fn main(init: std.process.Init) !void {
    var buffer: [256]u8 = undefined;
    var file: std.Io.File.Writer = .init(.stdout(), init.io, &buffer);
    const out = &file.interface;
    var b = [5]Body{
        planet(0, 0, 0, 0, 0, 0, 1),
        planet(4.84143144246472090e+00, -1.16032004402742839e+00, -1.03622044471123109e-01, 1.66007664274403694e-03, 7.69901118419740425e-03, -6.90460016972063023e-05, 9.54791938424326609e-04),
        planet(8.34336671824457987e+00, 4.12479856412430479e+00, -4.03523417114321381e-01, -2.76742510726862411e-03, 4.99852801234917238e-03, 2.30417297573763929e-05, 2.85885980666130812e-04),
        planet(1.28943695621391310e+01, -1.51111514016986312e+01, -2.23307578892655734e-01, 2.96460137564761618e-03, 2.37847173959480950e-03, -2.96589568540237556e-05, 4.36624404335156298e-05),
        planet(1.53796971148509165e+01, -2.59193146099879641e+01, 1.79258772950371181e-01, 2.68067772490389322e-03, 1.62824170038242295e-03, -9.51592254519715870e-05, 5.15138902046611451e-05),
    };
    var px: f64 = 0;
    var py: f64 = 0;
    var pz: f64 = 0;
    for (b) |p| {
        px += p.vx * p.mass;
        py += p.vy * p.mass;
        pz += p.vz * p.mass;
    }
    b[0].vx = -px / solar;
    b[0].vy = -py / solar;
    b[0].vz = -pz / solar;
    try out.print("{d}\n", .{@as(i64, @intFromFloat(@floor(energy(&b) * 1e9)))});
    for (0..5_000_000) |_| advance(&b, 0.01);
    try out.print("{d}\n", .{@as(i64, @intFromFloat(@floor(energy(&b) * 1e9)))});
    try out.flush();
}
