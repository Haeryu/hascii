const std = @import("std");
const Geometry = @import("Geometry.zig");
const pixel = @import("pixel.zig");
const art_image = @import("art_image.zig");
const layers = @import("print/layers.zig");
const facets = @import("mosaic/facets.zig");
const print = @import("print/print.zig");
const sketch = @import("print/sketch.zig");

const LayerOptions = struct { levels: layers.LayerCount, original: bool };

pub const Options = union(enum) {
    poly: struct { points: u32, palette: enum { original, vivid, marine } },
    paper: LayerOptions,
    stipple: struct { dots: u18, gain: u8, black: bool },
    engraving: struct { spacing: u16, density: u8, original: bool },
    halftone: struct { pitch: u16, gain: u8, screen: enum { cmyk, black, original } },
    pop: LayerOptions,
    foil: LayerOptions,
    sketch: struct { density: u8, pressure: u8, tool: enum { pencil, ballpoint, charcoal }, original: bool },
};

pub const Style = std.meta.Tag(Options);

pub fn trace(allocator: std.mem.Allocator, workspace: *pixel.Workspace, out: *Geometry, image: *const art_image.Image, options: *const Options) !usize {
    try image.clip(allocator, out);
    return switch (options.*) {
        .poly => |params| facets.mesh(allocator, out, image, params.points, @backingInt(params.palette)),
        .paper, .pop, .foil => |params| layers.trace(allocator, workspace, out, image, options.*, params.levels, params.original),
        .stipple => |params| print.stipple(allocator, image, out, params.dots, params.gain, @intFromBool(params.black)),
        .engraving => |params| print.engrave(allocator, image, out, params.spacing, params.density, params.original),
        .halftone => |params| print.halftone(allocator, image, out, params.pitch, params.gain, @backingInt(params.screen)),
        .sketch => |params| sketch.strokes(allocator, out, image, params.density, params.pressure, @backingInt(params.tool), params.original),
    };
}
