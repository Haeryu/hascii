const std = @import("std");
const art = @import("../art.zig");
const art_image = @import("../art_image.zig");
const colors = @import("../color.zig");
const contours = @import("../contours.zig");
const Geometry = @import("../Geometry.zig");
const pixel = @import("../pixel.zig");
const vector = @import("../vector.zig");

// Order the palette by luminance so each layer contains all darker layers.
pub const max_layers = 16;
pub const LayerCount = u5;

const Separation = struct {
    colors: [max_layers]u32,
    count: LayerCount,
    ranks: []const u8,

    fn mask(self: *const Separation, scanner: *contours.Scanner, index: u4) void {
        const width = scanner.stride - 2;
        for (0..@divExact(self.ranks.len, width)) |y| {
            const ranks = self.ranks[y * width ..][0..width];
            for (scanner.row(y), ranks) |*coverage, rank| {
                coverage.* = @floatFromInt(@intFromBool(rank > index));
            }
        }
    }
};

fn separate(allocator: std.mem.Allocator, workspace: *pixel.Workspace, image: *const art_image.Image, levels: LayerCount, ranks: []u8) !Separation {
    if (levels < 2 or levels > max_layers) return error.InvalidOptions;
    var table: [max_layers + 1]colors.RGBA = undefined;
    const palette_count = try pixel.render(
        allocator,
        workspace,
        image.data,
        image.width,
        .{ .colors = levels, .alpha_min = 1 },
        &table,
        &.{ .rgba = null, .indices = ranks },
    );
    const palette = table[0..palette_count];
    const first: pixel.ColorCount = @intFromBool(palette[0].alpha == 0);
    var result: Separation = .{ .colors = @splat(0), .count = @intCast(@max(palette_count - first, 1)), .ranks = ranks };
    var order: [max_layers]u8 = undefined;
    var remap: [max_layers + 1]u8 = @splat(0);
    for (first..palette_count, 0..) |id, i| {
        const lightness = colors.luminance(palette[id].toRGB());
        var j = i;
        while (j > 0 and lightness > colors.luminance(palette[order[j - 1]].toRGB())) : (j -= 1) {
            order[j] = order[j - 1];
        }
        order[j] = @intCast(id);
    }

    for (order[0 .. palette_count - first], 0..) |id, i| {
        result.colors[i] = palette[id].toHex();
        remap[id] = @intCast(i + 1);
    }

    for (ranks) |*rank| {
        rank.* = remap[rank.*];
    }

    return result;
}

pub fn trace(allocator: std.mem.Allocator, workspace: *pixel.Workspace, out: *Geometry, image: *const art_image.Image, style: art.Style, levels: LayerCount, original: bool) !usize {
    const pop_thresholds: [4]f32 = .{ 35, 80, 129, 187 };
    const tolerance: f32 = switch (style) {
        .paper => 0.85,
        .foil => 0.72,
        else => 0.7,
    };
    var path_count: usize = 0;
    {
        const source = if (original) separation: {
            // The final outline pass can overwrite ranks only after all layers have read them.
            const words = try std.math.divCeil(usize, image.data.len, @sizeOf(f32));
            try out.scanner.scratch.resize(allocator, words);
            const ranks = std.mem.sliceAsBytes(out.scanner.scratch.items)[0..image.data.len];
            break :separation try separate(allocator, workspace, image, levels, ranks);
        } else null;
        const layer_count: LayerCount = if (source) |*separation| separation.count else switch (style) {
            .pop => pop_thresholds.len + 1,
            else => levels,
        };
        try out.addWords(allocator, &.{layer_count});
        try out.scanner.prepare(allocator, image.width, image.height);
        if (source) |*separation| {
            for (separation.colors[0..layer_count]) |color| try out.addWords(allocator, &.{@intCast(color)});
        } else {
            for (0..image.height) |y| {
                vector.intensity(@ptrCast(image.data[y * image.width ..][0..image.width]), out.scanner.row(y), .plate);
            }
        }
        for (1..layer_count) |i| {
            if (i > 1) out.scanner.rewind();
            const level = if (source) |*separation| mask: {
                separation.mask(&out.scanner, @intCast(i));
                break :mask 0.5;
            } else switch (style) {
                .pop => pop_thresholds[i - 1],
                else => 256 * @as(f32, @floatFromInt(i)) / @as(f32, @floatFromInt(layer_count)),
            };
            path_count += try art_image.loops(allocator, out, level, tolerance);
        }
        if (style == .paper) return layer_count;
    }
    const lines = try image.outlines(allocator, out, if (style == .foil) 17 else 16, if (style == .foil) 0.45 else 0.48);
    return if (style == .pop) path_count + lines else path_count;
}

test "separation preserves nonzero alpha and writes only the supplied ranks" {
    const data: [4]u32 = .{ 0x00112233, 0x01ffffff, 0x7f000000, 0xff000000 };
    const image: art_image.Image = try .init(&data, 2);
    var ranks: [4]u8 = undefined;
    var workspace: pixel.Workspace = .init;
    defer workspace.deinit(std.testing.allocator);
    const layers = try separate(std.testing.allocator, &workspace, &image, max_layers, &ranks);
    try std.testing.expectEqual(2, layers.count);
    try std.testing.expectEqualSlices(u8, &.{ 0, 1, 2, 2 }, &ranks);
    try std.testing.expectEqualSlices(u32, &.{ 0xffffff, 0 }, layers.colors[0..layers.count]);
}
