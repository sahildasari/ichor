// Same data and the same stable sorts (std.mem.sort) as ../sorting.ic.
const std = @import("std");
const gpa = std.heap.smp_allocator;

fn rng(s: *u64) u64 {
    s.* = s.* *% 6364136223846793005 +% 1442695040888963407;
    return s.* >> 33;
}

const Rec = struct { key: u64, name: []u8 };

fn byRemainder(_: void, x: u64, y: u64) bool {
    return y % 1_000_003 < x % 1_000_003;
}
fn byKey(_: void, x: Rec, y: Rec) bool {
    return x.key < y.key;
}
fn byText(_: void, x: []u8, y: []u8) bool {
    return std.mem.lessThan(u8, x, y);
}

pub fn main(init: std.process.Init) !void {
    var buffer: [256]u8 = undefined;
    var file: std.Io.File.Writer = .init(.stdout(), init.io, &buffer);
    const out = &file.interface;
    var s: u64 = 42;
    const nums = try gpa.alloc(u64, 1_000_000);
    defer gpa.free(nums);
    for (nums) |*x| x.* = rng(&s);
    const by_key = try gpa.dupe(u64, nums);
    defer gpa.free(by_key);
    std.mem.sort(u64, nums, {}, std.sort.asc(u64));
    std.mem.sort(u64, by_key, {}, byRemainder);
    const recs = try gpa.alloc(Rec, 300_000);
    defer gpa.free(recs);
    defer for (recs) |r| gpa.free(r.name);
    for (recs, 0..) |*r, i| r.* = .{ .key = rng(&s) % 1000, .name = try std.fmt.allocPrint(gpa, "rec {d}", .{i}) };
    std.mem.sort(Rec, recs, {}, byKey);
    const words = try gpa.alloc([]u8, 300_000);
    defer gpa.free(words);
    defer for (words) |x| gpa.free(x);
    for (words) |*x| x.* = try std.fmt.allocPrint(gpa, "w{d}", .{rng(&s)});
    std.mem.sort([]u8, words, {}, byText);
    try out.print("{d} {d}\n", .{ nums[1000], nums[999_999] });
    try out.print("{d} {d}\n", .{ by_key[0] % 1_000_003, by_key[999_999] % 1_000_003 });
    try out.print("{s} {s}\n", .{ recs[0].name, recs[299_999].name });
    try out.print("{s} {s}\n", .{ words[0], words[299_999] });
    try out.flush();
}
