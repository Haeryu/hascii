const color = @import("../color.zig");
const std = @import("std");

pub const air = std.math.maxInt(u32);

const Entry = struct {
    key: u32,
    value: u32,

    const empty: Entry = .{ .key = 0, .value = 0 };
};

threadlocal var memo: [color.cache_length]Entry = @splat(.empty);

fn oklab(pixel: color.RGBA) u32 {
    // Black must not match an unused cache entry.
    const key = pixel.toHex() | 0x1000000;
    const slot = color.cacheIndexHash(key);
    const entry = &memo[slot];
    if (entry.key == key) return entry.value;
    const lab = pixel.toLab();
    const light: u32 = @round(1023 * lab[0]);
    const lab_a: u32 = @round(512 + 1023 * lab[1]);
    const lab_b: u32 = @round(512 + 1023 * lab[2]);
    entry.* = .{ .key = key, .value = light | (lab_a << 10) | (lab_b << 20) };
    return entry.value;
}

// The GPU reads this same 10-bit Oklab layout. Zero means transparent.
pub const Patch = extern struct {
    mean: u32,
    quarters: [4]u32,
    detail: [16]u32,

    pub fn focus(self: *Patch, pixel: u32) void {
        if (self.mean != 0) self.mean = oklab(@fromBackingInt(pixel));
    }

    pub fn read(pixels: []const u32, stride: usize) Patch {
        var result: Patch = undefined;
        var sum: @Vector(3, u32) = @splat(0);
        var coverage: u32 = 0;
        var sums: [4][3]u32 = @splat(@splat(0));
        var amounts: [4]u32 = @splat(0);
        for (&result.detail, 0..) |*sample, i| {
            const pixel: color.RGBA = @fromBackingInt(pixels[(i / 4) * stride + i % 4]);
            const alpha: u32 = pixel.alpha;
            const channels = pixel.toChannels();
            const weighted = @as(@Vector(3, u32), channels) * @as(@Vector(3, u32), @splat(alpha));
            const quadrant = (i / 8) * 2 + (i % 4) / 2;
            sums[quadrant] = @as(@Vector(3, u32), sums[quadrant]) + weighted;
            amounts[quadrant] += alpha;
            sum += weighted;
            coverage += alpha;
            sample.* = if (alpha == 0) 0 else oklab(pixel);
        }
        for (&result.quarters, sums, amounts) |*quarter, channel_sums, alpha_sum| {
            quarter.* = if (alpha_sum == 0) 0 else oklab(.average(&channel_sums, alpha_sum));
        }
        const totals: [3]u32 = sum;
        result.mean = if (coverage == 0) 0 else oklab(.average(&totals, coverage));
        return result;
    }
};

const Costs = @Vector(4, u32);

fn distances(samples: Costs, tiles: Costs) Costs {
    const mask: Costs = @splat(1023);
    var total: Costs = @splat(0);
    for ([3]u5{ 0, 10, 20 }) |shift| {
        const shifts: @Vector(4, u5) = @splat(shift);
        const delta = ((samples >> shifts) & mask) -% ((tiles >> shifts) & mask);
        total += delta *% delta;
    }
    const zero: Costs = @splat(0);
    return @select(u32, samples == zero, zero, total);
}

// Sharing this kernel between the initial bound and both searches reduces SIMD spills in V8.
noinline fn detailCost(sample: *const Patch, tile: *const Patch, budget: u32) u32 {
    const cost = 4 * @reduce(.Add, distances(sample.quarters, tile.quarters));
    if (cost >= budget) return cost;
    var total: Costs = @splat(0);
    for (0..4) |row| {
        total += distances(sample.detail[row * 4 ..][0..4].*, tile.detail[row * 4 ..][0..4].*);
    }
    return cost + @reduce(.Add, total);
}

const mean_weight = 80;
const face_lanes = std.simd.suggestVectorLength(u32) orelse 1;

// Separate channels let each batch use contiguous loads on targets without gather.
fn batchMeans(comptime T: type, faces: []const Patch, storage: []u32) []const [3][face_lanes]T {
    const count = (faces.len + face_lanes - 1) / face_lanes;
    const batches: [][3][face_lanes]T = @ptrCast(storage[0 .. count * face_lanes * 3]);
    for (batches, 0..) |*batch, i| {
        for (0..face_lanes) |lane| {
            const mean = faces[@min(i * face_lanes + lane, faces.len - 1)].mean;
            for (batch, [3]u5{ 0, 10, 20 }) |*channel, shift| {
                const value = (mean >> shift) & 1023;
                channel[lane] = if (T == f32) @floatFromInt(value) else @intCast(value);
            }
        }
    }
    return batches;
}

// Dithering moves the target off the integer grid.
fn closest(comptime T: type, sample: *const Patch, faces: []const Patch, means: []const [3][face_lanes]T, target: *const [3]T, weight: T, initial: T, previous: u32) u32 {
    const Scores = @Vector(face_lanes, T);
    const Mask = @Int(.unsigned, face_lanes);
    var best = initial;
    var index = previous;
    for (means, 0..) |*batch, group| {
        var distance: Scores = @splat(0);
        for (batch, target) |*channel, value| {
            const delta = @as(Scores, channel.*) - @as(Scores, @splat(value));
            distance += delta * delta;
        }
        const coarse = distance * @as(Scores, @splat(weight));
        var lanes: Mask = @bitCast(coarse < @as(Scores, @splat(best)));
        if (lanes == 0) continue;
        const scores: [face_lanes]T = coarse;
        // Preserve palette order on ties.
        while (lanes != 0) : (lanes &= lanes - 1) {
            const lane = @ctz(lanes);
            const id = group * face_lanes + lane;
            if (id >= faces.len) break;
            if (scores[lane] >= best) continue;
            const budget = best - scores[lane];
            const detail_limit: u32 = if (T == f32) @ceil(if (budget > 1e9) 1e9 else budget) else @intCast(budget);
            const extra = detailCost(sample, &faces[id], detail_limit);
            const cost = scores[lane] + if (T == f32) @as(f32, @floatFromInt(extra)) else @as(i32, @intCast(extra));
            if (cost < best) {
                if (cost == 0) return @intCast(id);
                best = cost;
                index = @intCast(id);
            }
        }
    }
    return index;
}

pub fn match(samples: []const Patch, faces: []const Patch, out: []u32, storage: []u32) void {
    const means = batchMeans(i32, faces, storage);
    var previous: u32 = air;
    for (samples, out) |*sample, *index| {
        if (sample.mean == 0) {
            index.* = air;
            continue;
        }
        const target: [3]i32 = unpack(i32, sample.mean);
        var budget: i32 = std.math.maxInt(i32);
        if (previous < faces.len) {
            const tile = &faces[previous];
            const delta = unpack(i32, tile.mean) - target;
            const detail: i32 = @intCast(detailCost(sample, tile, std.math.maxInt(u32)));
            // The previous tile bounds the search. Include ties to preserve palette order.
            budget = mean_weight * @reduce(.Add, delta * delta) + detail + 1;
        }
        previous = closest(i32, sample, faces, means, &target, mean_weight, budget, air);
        index.* = previous;
    }
}

fn unpack(comptime T: type, encoded: u32) @Vector(3, T) {
    const channels = @Vector(3, u32){ encoded & 1023, (encoded >> 10) & 1023, (encoded >> 20) & 1023 };
    return if (T == f32) @floatFromInt(channels) else @intCast(channels);
}

// The 2×2 box filter gives the residual kernel [1,2,1]² / 16.
// The candidate weight already includes its centre.
pub fn dither(samples: []const Patch, faces: []const Patch, indices: []u32, width: usize, x: u32, y: u32, storage: []u32) void {
    const means = batchMeans(f32, faces, storage);
    const height = samples.len / width;
    const spatial: f32 = 32;
    // Use global coordinates so overlapping tiles make identical decisions.
    for (0..8) |pass| {
        var row = ((pass >> 1) ^ y) & 1;
        while (row < height) : (row += 2) {
            var col = (pass ^ x) & 1;
            while (col < width) : (col += 2) {
                const noise_phase = 0.06711056 * @as(f64, @floatFromInt(x + col)) + 0.00583715 * @as(f64, @floatFromInt(y + row));
                const phase = 52.982 * (noise_phase - @floor(noise_phase));
                const early = phase - @floor(phase) < 0.5;
                if (early != (pass < 4)) continue;
                const i = row * width + col;
                if (indices[i] >= faces.len) continue;
                var residual: @Vector(3, f32) = @splat(0);
                for (row -| 1..@min(height, row + 2)) |neighbor_y| for (col -| 1..@min(width, col + 2)) |neighbor_x| {
                    const k = neighbor_y * width + neighbor_x;
                    if (k == i or indices[k] >= faces.len) continue;
                    const difference = unpack(f32, faces[indices[k]].mean) - unpack(f32, samples[k].mean);
                    residual += if (neighbor_x == col or neighbor_y == row) difference + difference else difference;
                };
                const sample = &samples[i];
                const weight = mean_weight + 4 * spatial;
                const desired: [3]f32 = unpack(f32, sample.mean) - residual * @as(@Vector(3, f32), @splat(spatial / weight));
                const base = &faces[indices[i]];
                const base_delta = unpack(f32, base.mean) - desired;
                const best = weight * @reduce(.Add, base_delta * base_delta) + @as(f32, @floatFromInt(detailCost(sample, base, std.math.maxInt(u32))));
                indices[i] = closest(f32, sample, faces, means, &desired, weight, best, indices[i]);
            }
        }
    }
}

test "same mean colours still match along their grain" {
    var pixels: [32]u32 = undefined;
    for (0..16) |i| {
        pixels[i] = if (i % 4 < 2) 0xff000000 else 0xffffffff;
        pixels[16 + i] = if (i < 8) 0xff000000 else 0xffffffff;
    }
    const faces: [2]Patch = .{ Patch.read(&pixels, 4), Patch.read(pixels[16..], 4) };
    try std.testing.expectEqual(faces[0].mean, faces[1].mean);
    var out: [2]u32 = undefined;
    var storage: [3 * @max(face_lanes, 2)]u32 = undefined;
    match(&.{ faces[1], faces[0] }, &faces, &out, &storage);
    try std.testing.expectEqualSlices(u32, &.{ 1, 0 }, &out);
}

test "transparent RGB is ignored while opaque black still needs a block" {
    var pixels: [16]u32 = @splat(0x00ffffff);
    const invisible = Patch.read(&pixels, 4);
    pixels[7] = 0xff000000;
    const mixed = Patch.read(&pixels, 4);
    @memset(&pixels, 0xff000000);
    const black = Patch.read(&pixels, 4);
    try std.testing.expectEqual(black.mean, mixed.mean);
    var out: [2]u32 = undefined;
    var storage: [3 * @max(face_lanes, 2)]u32 = undefined;
    match(&.{ invisible, mixed }, &.{black}, &out, &storage);
    try std.testing.expectEqualSlices(u32, &.{ air, 0 }, &out);
}

test "dithering reduces neighbourhood bias and never fills transparent slots" {
    const black = Patch.read(&@as([16]u32, @splat(0xff000000)), 4);
    const white = Patch.read(&@as([16]u32, @splat(0xffffffff)), 4);
    const gray = Patch.read(&@as([16]u32, @splat(0xff484848)), 4);
    const faces: [2]Patch = .{ black, white };
    var targets: [64]Patch = @splat(gray);
    targets[23] = Patch.read(&@as([16]u32, @splat(0)), 4);
    var ids: [64]u32 = undefined;
    var storage: [3 * @max(face_lanes, 2)]u32 = undefined;
    match(&targets, &faces, &ids, &storage);
    try std.testing.expectEqual(0, std.mem.countScalar(u32, &ids, 1));
    dither(&targets, &faces, &ids, 8, 0, 0, &storage);
    const bright = std.mem.countScalar(u32, &ids, 1);
    try std.testing.expect(bright > 0 and bright < 32);
    try std.testing.expectEqual(air, ids[23]);
}

test "a partial batch may win but a tied face in a later batch cannot replace the first" {
    const black = Patch.read(&@as([16]u32, @splat(0xff000000)), 4);
    const white = Patch.read(&@as([16]u32, @splat(0xffffffff)), 4);
    var faces: [face_lanes + 1]Patch = @splat(black);
    faces[face_lanes] = white;
    var storage: [6 * face_lanes]u32 = undefined;
    var index: [1]u32 = undefined;
    match(&.{white}, &faces, &index, &storage);
    try std.testing.expectEqual(face_lanes, index[0]);
    faces[0] = white;
    match(&.{white}, &faces, &index, &storage);
    try std.testing.expectEqual(0, index[0]);
}

test "the previous match cannot win a tie over an earlier face" {
    const first: Patch = .{ .mean = 9, .quarters = @splat(1), .detail = @splat(1) };
    var second = first;
    second.mean = 11;
    var between = first;
    between.mean = 10;
    var storage: [3 * @max(face_lanes, 2)]u32 = undefined;
    var ids: [3]u32 = undefined;
    match(&.{ second, between, between }, &.{ first, second }, &ids, &storage);
    try std.testing.expectEqualSlices(u32, &.{ 1, 0, 0 }, &ids);
}
