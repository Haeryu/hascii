const std = @import("std");

pub const Lab = [3]f32;
pub const RGB = [3]f32;
pub const Vector = @Vector(3, f32);
pub const Channels = [4]f32;
pub const ChannelVector = @Vector(4, f32);
pub const distance_weights: Channels = .{ 0.30, 0.55, 0.15, 0 };
pub const luma_weights: RGB = .{ 0.26, 0.62, 0.12 };

// Canvas uses RGBA bytes. Terminal cells and SVG use 0xRRGGBB.
pub const RGBA = bitpack struct(u32) {
    red: u8,
    green: u8,
    blue: u8,
    alpha: u8,

    pub const transparent: RGBA = @fromBackingInt(0);

    pub fn fromChannels(bytes: [3]u8, alpha: u8) RGBA {
        return .{ .red = bytes[0], .green = bytes[1], .blue = bytes[2], .alpha = alpha };
    }

    pub fn average(sums: *const [3]u32, count: u32) RGBA {
        const rounded = @as(@Vector(3, u32), sums.*) + @as(@Vector(3, u32), @splat(count / 2));
        const channels = rounded / @as(@Vector(3, u32), @splat(count));
        return .fromChannels(@as(@Vector(3, u8), @intCast(channels)), 255);
    }

    pub fn toChannels(self: RGBA) [3]u8 {
        return .{ self.red, self.green, self.blue };
    }

    pub fn fromHex(rgb: u32) RGBA {
        return @fromBackingInt(@byteSwap((rgb << 8) | 255));
    }

    pub fn toHex(self: RGBA) u32 {
        return @byteSwap(@backingInt(self)) >> 8;
    }

    pub fn toRGB(self: RGBA) RGB {
        return .{ @floatFromInt(self.red), @floatFromInt(self.green), @floatFromInt(self.blue) };
    }

    pub fn toLab(self: RGBA) Lab {
        // Only black would give the cube-root iteration a zero denominator.
        if ((@backingInt(self) & 0xffffff) == 0) return @splat(0);
        const red: Vector = @splat(linear[self.red]);
        const green: Vector = @splat(linear[self.green]);
        const blue: Vector = @splat(linear[self.blue]);
        const lms = red * Vector{ 0.41222147, 0.21190350, 0.08830246 } +
            green * Vector{ 0.53633254, 0.68069955, 0.28171884 } +
            blue * Vector{ 0.05144599, 0.10739696, 0.62997870 };

        // Match std.math.cbrt(f32) rounding with two double-precision Halley steps.
        const Bits = @Vector(3, u32);
        const Wide = @Vector(3, f64);
        const exponent_bias: Bits = @splat(709958130);
        const seed = @as(Bits, @bitCast(lms)) / @as(Bits, @splat(3)) + exponent_bias;
        const value: Wide = @floatCast(lms);
        var root: Wide = @floatCast(@as(Vector, @bitCast(seed)));
        for (0..2) |_| {
            const cube = root * root * root;
            root = root * (value + value + cube) / (value + cube + cube);
        }
        const components: Vector = @floatCast(root);
        const l: Vector = @splat(components[0]);
        const m: Vector = @splat(components[1]);
        const s: Vector = @splat(components[2]);
        return l * Vector{ 0.21045426, 1.97799850, 0.02590404 } +
            m * Vector{ 0.79361779, -2.42859221, 0.78277177 } +
            s * Vector{ -0.00407205, 0.45059371, -0.80867577 };
    }
};

// Finite input lets WASM avoid scalar fminf/fmaxf calls for NaN handling.
pub fn clampFinite(value: anytype, low: @TypeOf(value), high: @TypeOf(value)) @TypeOf(value) {
    if (@TypeOf(value) == f32) return if (value < low) low else if (value > high) high else value;
    const bounded = @select(f32, value < low, low, value);
    return @select(f32, value > high, high, bounded);
}

pub fn rgbToHex(value: Vector) u32 {
    const bytes: @Vector(3, u8) = @round(clampFinite(value, @as(Vector, @splat(0)), @as(Vector, @splat(255))));
    return RGBA.fromChannels(bytes, 255).toHex();
}

pub fn luminance(color: Vector) f32 {
    return @reduce(.Add, color * @as(Vector, luma_weights));
}

pub fn mix(from: Vector, to: Vector, fraction: f32) Vector {
    return from + (to - from) * @as(Vector, @splat(fraction));
}

const swap_lanes = std.simd.suggestVectorLength(u32) orelse 1;

pub fn swapRedBlue(pixels: []RGBA, comptime empty_is_white: bool) bool {
    const Pixels = @Vector(swap_lanes, u32);
    const shuffle = comptime blk: {
        var order: [4 * swap_lanes]i32 = undefined;
        for (0..swap_lanes) |lane| {
            const base = 4 * lane;
            order[base..][0..4].* = .{ base + 2, base + 1, base, base + 3 };
        }
        break :blk order;
    };
    var has_alpha = false;
    var offset: usize = 0;
    while (offset + swap_lanes <= pixels.len) : (offset += swap_lanes) {
        const source: Pixels = @bitCast(pixels[offset..][0..swap_lanes].*);
        const bytes: @Vector(4 * swap_lanes, u8) = @bitCast(source);
        const swapped: Pixels = @bitCast(@shuffle(u8, bytes, undefined, shuffle));
        has_alpha = has_alpha or @reduce(.Or, source < @as(Pixels, @splat(0xff000000)));
        const result = if (empty_is_white) @select(u32, source < @as(Pixels, @splat(1 << 24)), @as(Pixels, @splat(0xffffff)), swapped) else swapped;
        pixels[offset..][0..swap_lanes].* = @bitCast(result);
    }
    for (pixels[offset..]) |*pixel| {
        has_alpha = has_alpha or pixel.alpha != 255;
        if (empty_is_white and pixel.alpha == 0) {
            pixel.* = .{ .red = 255, .green = 255, .blue = 255, .alpha = 0 };
        } else {
            const red = pixel.red;
            pixel.red = pixel.blue;
            pixel.blue = red;
        }
    }
    return has_alpha;
}

pub const CacheIndex = u14;
pub const cache_length = 1 << @bitSizeOf(CacheIndex);

pub fn cacheIndexHash(key: u32) CacheIndex {
    const shift = @bitSizeOf(u32) - @bitSizeOf(CacheIndex);
    return @intCast((key *% 0x9e3779b9) >> shift);
}

const linear = blk: {
    @setEvalBranchQuota(100000);
    var values: [256]f32 = undefined;
    for (&values, 0..) |*v, i| {
        const x = @as(f32, @floatFromInt(i)) / 255;
        v.* = if (x <= 0.04045) x / 12.92 else std.math.pow(f32, (x + 0.055) / 1.055, 2.4);
    }
    break :blk values;
};

test "RGBA bytes round trip without confusing the SVG colour order" {
    const pixel: RGBA = .fromChannels(.{ 0x12, 0x34, 0x56 }, 0x78);
    try std.testing.expectEqual(@as(u32, 0x78563412), @backingInt(pixel));
    try std.testing.expectEqual(@as(u32, 0x123456), pixel.toHex());
    try std.testing.expectEqual(@as(u32, 0x123456), rgbToHex(pixel.toRGB()));
    try std.testing.expectEqualSlices(u8, &.{ 0x12, 0x34, 0x56 }, &pixel.toChannels());
}

test "all SIMD lanes and trailing RGBA pixels swap red and blue identically" {
    const sample: RGBA = .fromChannels(.{ 3, 7, 11 }, 192);
    var pixels: [2 * swap_lanes + 3]RGBA = @splat(sample);
    pixels[2].alpha = 0;
    pixels[pixels.len - 1].alpha = 0;
    const original = pixels;
    try std.testing.expect(swapRedBlue(&pixels, false));
    for (pixels, original) |pixel, source| {
        try std.testing.expectEqual(source.red, pixel.blue);
        try std.testing.expectEqual(source.blue, pixel.red);
        try std.testing.expectEqual(source.alpha, pixel.alpha);
    }
    try std.testing.expect(swapRedBlue(&pixels, true));
    for (pixels, original) |pixel, source|
        try std.testing.expectEqual(if (source.alpha == 0) @as(u32, 0x00ffffff) else @backingInt(source), @backingInt(pixel));
}
