const std = @import("std");
const engine = @import("engine.zig");
const Scratch = @import("../Scratch.zig");
const colors = @import("../color.zig");

pub const Mode = enum {
    ascii,
    selected,
    braille,
};

const pixel_lanes = @min(128, std.simd.suggestVectorLength(f32) orelse 1);

// Transposing on write lets both passes use the same sliding sum.
fn box(input: []const f32, output: []f32, width: usize, radius: u8) void {
    const height = input.len / width;
    // Two WASM vectors share one bounds check. Both grid axes are multiples of eight.
    const lanes = @min(8, 2 * pixel_lanes);
    const Samples = @Vector(lanes, f32);
    var x: usize = 0;
    while (x < width) : (x += lanes) {
        var sum: Samples = @splat(0);
        for (0..@min(radius, height)) |y| {
            sum += input[y * width + x ..][0..lanes].*;
        }
        for (0..height) |y| {
            if (y + radius < height) sum += input[(y + radius) * width + x ..][0..lanes].*;
            if (y > radius) sum -= input[(y - radius - 1) * width + x ..][0..lanes].*;
            const sample_count = @min(height, y + radius + 1) - (y -| radius);
            const value: [lanes]f32 = sum / @as(Samples, @splat(@floatFromInt(sample_count)));
            for (0..lanes) |j| output[(x + j) * height + y] = value[j];
        }
    }
}

fn smooth(input: []const f32, output: []f32, tmp: []f32, width: usize, radius: u8) void {
    box(input, tmp, width, radius);
    box(tmp, output, input.len / width, radius);
}

const Shape = struct {
    index: engine.GlyphIndex,
    alpha: [128]f32,
    energy: f32,
    left: [4]f32,
    right: [4]f32,

    fn init(input: *const engine.Input, index: engine.GlyphIndex) Shape {
        var result: Shape = .{ .index = index, .alpha = undefined, .energy = 0, .left = @splat(0), .right = @splat(0) };
        var coverage: [128]f32 = undefined;
        var tmp: [128]f32 = undefined;
        for (&coverage, input.alpha) |*opacity, byte| opacity.* = @as(f32, @floatFromInt(byte)) / 255;
        smooth(&coverage, &result.alpha, &tmp, 8, 1);
        for (result.alpha, 0..) |sample, i| {
            result.energy += sample * sample;
            if (i % 8 == 0) result.left[i / 32] += sample / 4;
            if (i % 8 == 7) result.right[i / 32] += sample / 4;
        }
        return result;
    }
};

const Choice = struct {
    shape: engine.GlyphIndex,
    cost: f32,
    prev: u3,
};

// Penalize discontinuities across cells so a stroke can continue through a row.
const shortlist_size = 6;
const Choices = [shortlist_size]Choice;

fn asciiRow(target: []const f32, shapes: []const Shape, inputs: []const engine.Input, paths: []Choices, cells: []engine.Cell) void {
    const width = cells.len * 8;
    const k = @min(shapes.len, paths[0].len);
    for (paths, 0..) |*choices, x| {
        var tile: [128]f32 = undefined;
        for (0..16) |y| {
            const sample = target[y * width + x * 8 ..][0..8];
            tile[y * 8 ..][0..8].* = sample.*;
        }
        const candidates = choices[0..k];
        for (candidates) |*candidate| candidate.* = .{ .shape = 0, .cost = std.math.inf(f32), .prev = 0 };
        // Grouping glyphs preserves the accumulation order within each dot product.
        const GlyphSamples = @Vector(4, f32);
        var start: usize = 0;
        while (start < shapes.len) : (start += 4) {
            var dots: [4][4]f32 = @splat(@splat(0));
            var batch: [4]*const Shape = undefined;
            for (&batch, 0..) |*glyph, lane| glyph.* = &shapes[@min(start + lane, shapes.len - 1)];
            for (0..32) |j| {
                const values: GlyphSamples = tile[j * 4 ..][0..4].*;
                for (&dots, batch) |*dot, glyph| {
                    dot.* = @as(GlyphSamples, dot.*) + values * @as(GlyphSamples, glyph.alpha[j * 4 ..][0..4].*);
                }
            }
            for (&dots, batch, 0..) |*dot, glyph, lane| {
                const id = start + lane;
                if (id == shapes.len) break;
                const cost = glyph.energy - 2 * @reduce(.Add, @as(GlyphSamples, dot.*));
                if (cost >= candidates[k - 1].cost) continue;
                var at = k - 1;
                while (at > 0 and cost < candidates[at - 1].cost) : (at -= 1) candidates[at] = candidates[at - 1];
                candidates[at] = .{ .shape = @intCast(id), .cost = cost, .prev = 0 };
            }
        }
        if (x == 0) continue;
        for (candidates) |*current| {
            if (!std.math.isFinite(current.cost)) continue;
            var best = std.math.inf(f32);
            for (paths[x - 1][0..k], 0..) |previous, j| {
                if (previous.cost >= best) continue;
                const edge = @as(@Vector(4, f32), shapes[previous.shape].right) - @as(@Vector(4, f32), shapes[current.shape].left);
                const gap = @reduce(.Add, edge * edge);
                const score = previous.cost + 1.4 * gap;
                if (score < best) {
                    best = score;
                    current.prev = @intCast(j);
                }
            }
            current.cost += best;
        }
    }
    var x = cells.len;
    var at: u3 = 0;
    for (paths[x - 1][0..k], 0..) |choice, i| {
        if (choice.cost < paths[x - 1][at].cost) at = @intCast(i);
    }
    while (x > 0) {
        x -= 1;
        const choice = paths[x][at];
        const index = shapes[choice.shape].index;
        cells[x] = .{ .codepoint = inputs[index].codepoint, .advance = 8, .index = @intCast(index), .foreground = 0, .background = 0xffffff };
        at = choice.prev;
    }
}

fn braille(pixels: []const f32, stride: usize) u32 {
    // Braille assigns the last two bits to the bottom row.
    const mask: [8]u8 = .{ 1, 8, 2, 16, 4, 32, 64, 128 };
    var bits: u8 = 0;
    for (mask, 0..) |bit, i| {
        const center_index = ((i >> 1) * 4 + 1) * stride + (i & 0b1) * 4 + 1;
        const sum = pixels[center_index] + pixels[center_index + 1] + pixels[center_index + stride] + pixels[center_index + stride + 1];
        if (sum > 0) bits |= bit;
    }
    return 0x2800 + @as(u32, bits);
}

const Channel = @Vector(pixel_lanes, f32);
fn darkness(pixels: *const [pixel_lanes]u32) [pixel_lanes]f32 {
    const Pixels = @Vector(pixel_lanes, u32);
    const mask: Pixels = @splat(255);
    const rgba: Pixels = pixels.*;
    const red: Channel = @floatFromInt((rgba >> @as(@Vector(pixel_lanes, u5), @splat(16))) & mask);
    const green: Channel = @floatFromInt((rgba >> @as(@Vector(pixel_lanes, u5), @splat(8))) & mask);
    const blue: Channel = @floatFromInt(rgba & mask);
    const brightness = red * @as(Channel, @splat(0.30)) + green * @as(Channel, @splat(0.56)) + blue * @as(Channel, @splat(0.14));
    return @as(Channel, @splat(1)) - brightness / @as(Channel, @splat(255));
}

pub const Workspace = struct {
    filters: Scratch,
    shapes: std.ArrayList(Shape),
    mode: Mode,
    glyphs: []const engine.Input,

    pub const empty: Workspace = .{ .filters = .empty, .shapes = .empty, .mode = .braille, .glyphs = &.{} };

    pub fn deinit(self: *Workspace, allocator: std.mem.Allocator) void {
        self.filters.deinit(allocator);
        self.shapes.deinit(allocator);

        self.* = undefined;
    }

    pub fn invalidate(self: *Workspace) void {
        self.shapes.clearRetainingCapacity();
        self.glyphs = &.{};
    }

    fn prepare(self: *Workspace, allocator: std.mem.Allocator, mode: Mode, inputs: []const engine.Input) !void {
        if (self.glyphs.len != 0 and self.mode == mode and self.glyphs.ptr == inputs.ptr and self.glyphs.len == inputs.len) return;
        self.invalidate();
        errdefer self.invalidate();
        const printable_count = '~' - ' ' + 1;
        const capacity = if (mode == .ascii) @min(inputs.len, printable_count) else inputs.len;
        try self.shapes.ensureTotalCapacityPrecise(allocator, capacity);
        var space = false;
        for (inputs, 0..) |*glyph, i| {
            if (mode == .ascii and (glyph.codepoint < ' ' or glyph.codepoint > '~')) continue;
            if (glyph.codepoint == ' ') space = true;
            try self.shapes.append(allocator, .init(glyph, @intCast(i)));
        }
        if (!space or self.shapes.items.len < 2) return error.NoPrintableASCII;
        self.mode = mode;
        self.glyphs = inputs;
    }
};

pub fn render(allocator: std.mem.Allocator, workspace: *Workspace, mode: Mode, inputs: []const engine.Input, pixels: []const u32, cols: usize, out: []engine.Cell) !void {
    if (inputs.len > engine.glyph_capacity) return error.TooManyGlyphs;
    if (cols == 0 or out.len == 0 or out.len % cols != 0 or pixels.len != out.len * 128) return error.BadSize;
    const width = cols * 8;
    if (mode != .braille) try workspace.prepare(allocator, mode, inputs);
    // Recompute brightness to avoid a fifth plane and a larger WASM size class.
    const scratch = try workspace.filters.get(allocator, f32, 4 * pixels.len);
    const tmp = scratch[0..pixels.len];
    const fine = scratch[pixels.len..][0..pixels.len];
    const local = scratch[2 * pixels.len ..][0..pixels.len];
    const wide = scratch[3 * pixels.len ..];
    for (0..pixels.len / pixel_lanes) |index| {
        const offset = index * pixel_lanes;
        fine[offset..][0..pixel_lanes].* = darkness(pixels[offset..][0..pixel_lanes]);
    }
    // Three box passes approximate a Gaussian.
    for (0..3) |pass| {
        smooth(if (pass == 0) fine else local, local, tmp, width, if (mode == .braille) 5 else 3);
        smooth(if (pass == 0) fine else wide, wide, tmp, width, if (mode == .braille) 11 else 8);
    }
    smooth(fine, fine, tmp, width, 1);
    if (mode == .braille) smooth(fine, fine, tmp, width, 1);
    const local_weight: Channel = @splat(0.65);
    const wide_weight: Channel = @splat(0.35);
    const detail_weight: Channel = @splat(0.18);
    for (0..pixels.len / pixel_lanes) |index| {
        const offset = index * pixel_lanes;
        const fine_value: Channel = fine[offset..][0..pixel_lanes].*;
        const local_value: Channel = local[offset..][0..pixel_lanes].*;
        const wide_value: Channel = wide[offset..][0..pixel_lanes].*;
        const intensity: Channel = darkness(pixels[offset..][0..pixel_lanes]);
        const background = local_weight * local_value + wide_weight * wide_value;
        const detail = fine_value - background + detail_weight * (intensity - fine_value);
        const response: Channel = switch (mode) {
            .braille => dots: {
                const contrast = detail_weight * (fine_value - @as(Channel, @splat(0.45)));
                const ink = fine_value - @as(Channel, @splat(0.67));
                const threshold = detail + @as(Channel, @splat(0.055));
                const solid = @select(f32, ink < threshold, ink, threshold);
                const line = detail + contrast - @as(Channel, @splat(0.024));
                break :dots @select(f32, line > solid, line, solid);
            },
            .ascii, .selected => letters: {
                const shade = @as(Channel, @splat(0.53)) * (fine_value - @as(Channel, @splat(0.23)));
                const value = @as(Channel, @splat(4)) * detail + shade;
                const limit: Channel = @splat(0.9);
                const zero: Channel = @splat(0);
                break :letters colors.clampFinite(value, zero, limit);
            },
        };
        fine[offset..][0..pixel_lanes].* = response;
    }
    if (mode == .braille) {
        for (out, 0..) |*cell, i| {
            const pos = (i / cols) * 16 * width + (i % cols) * 8;
            cell.* = .{ .codepoint = braille(fine[pos..], width), .advance = 8, .index = 0, .foreground = 0, .background = 0xffffff };
        }
        return;
    }

    smooth(fine, fine, tmp, width, 1);
    // The row path fits in the local contrast plane, which is no longer needed.
    comptime std.debug.assert(@sizeOf(Choices) <= 128 * @sizeOf(f32));
    const paths: []Choices = @ptrCast(local[0 .. cols * @sizeOf(Choices) / @sizeOf(f32)]);
    for (0..out.len / cols) |y| {
        asciiRow(fine[y * 16 * width ..], workspace.shapes.items, inputs, paths, out[y * cols ..][0..cols]);
    }
}

test "braille maps the two bottom dots to bits six and seven" {
    var samples: [128]f32 = @splat(0);
    try std.testing.expectEqual(@as(u32, 0x2800), braille(&samples, 8));
    samples[1 * 8 + 1] = 1;
    samples[13 * 8 + 1] = 1;
    samples[13 * 8 + 5] = 1;
    try std.testing.expectEqual(@as(u32, 0x28c1), braille(&samples, 8));
    try std.testing.expectEqual(@as(u32, 0x28ff), braille(&@as([128]f32, @splat(1)), 8));
}

test "ASCII admits printable ASCII only and selects a space on white" {
    var workspace: Workspace = .empty;
    defer workspace.deinit(std.testing.allocator);
    const inputs: [3]engine.Input = .{
        .{ .codepoint = 0x2591, .advance = 8, .alpha = @splat(0) },
        .{ .codepoint = ' ', .advance = 8, .alpha = @splat(0) },
        .{ .codepoint = '#', .advance = 8, .alpha = @splat(100) },
    };
    var single: [1]engine.Cell = undefined;
    const white: [128]u32 = @splat(0xffffff);
    const black: [128]u32 = @splat(0);
    try render(std.testing.allocator, &workspace, .ascii, &inputs, &white, 1, &single);
    try std.testing.expectEqual(@as(u32, ' '), single[0].codepoint);
    try render(std.testing.allocator, &workspace, .ascii, &inputs, &black, 1, &single);
    try std.testing.expectEqual(@as(u32, '#'), single[0].codepoint);
    try render(std.testing.allocator, &workspace, .braille, &.{}, &white, 1, &single);
    try std.testing.expectEqual(@as(u32, 0x2800), single[0].codepoint);
}

test "ASCII selection depends on glyph coverage, not the name of the glyph" {
    var tracker: std.testing.FailingAllocator = .init(std.testing.allocator, .{});
    const allocator = tracker.allocator();
    var workspace: Workspace = .empty;
    defer workspace.deinit(allocator);
    var inputs: [3]engine.Input = .{
        .{ .codepoint = ' ', .advance = 8, .alpha = @splat(0) },
        .{ .codepoint = 'x', .advance = 8, .alpha = @splat(0) },
        .{ .codepoint = '/', .advance = 8, .alpha = @splat(0) },
    };
    for (0..16) |y| {
        inputs[1].alpha[8 * y + 3] = 255;
        inputs[2].alpha[8 * y + 7 - y / 2] = 255;
    }
    var pixels: [128]u32 = @splat(0xffffff);
    for (0..16) |y| pixels[8 * y + 3] = 0;
    var result: [1]engine.Cell = undefined;
    try render(allocator, &workspace, .ascii, &inputs, &pixels, 1, &result);
    try std.testing.expectEqual(@as(u32, 'x'), result[0].codepoint);
    const allocations = tracker.allocations;
    try render(allocator, &workspace, .ascii, &inputs, &pixels, 1, &result);
    std.mem.swap([128]u8, &inputs[1].alpha, &inputs[2].alpha);
    workspace.invalidate();
    try render(allocator, &workspace, .ascii, &inputs, &pixels, 1, &result);
    try std.testing.expectEqual(@as(u32, '/'), result[0].codepoint);
    try std.testing.expectEqual(allocations, tracker.allocations);
}

test "flat fields of any size do not introduce false marks" {
    var workspace: Workspace = .empty;
    defer workspace.deinit(std.testing.allocator);
    const inputs: [2]engine.Input = .{
        .{ .codepoint = ' ', .advance = 8, .alpha = @splat(0) },
        .{ .codepoint = '@', .advance = 8, .alpha = @splat(100) },
    };
    const pixels = try std.testing.allocator.alloc(u32, 20 * 9 * 128);
    defer std.testing.allocator.free(pixels);
    @memset(pixels, 0xffffff);
    var cells: [20 * 9]engine.Cell = undefined;
    for ([_]usize{ 1, 2, 9, 18, 20, 30, 45 }) |cols| {
        try render(std.testing.allocator, &workspace, .ascii, &inputs, pixels, cols, &cells);
        for (&cells) |*cell| try std.testing.expectEqual(@as(u32, ' '), cell.codepoint);
    }
}
