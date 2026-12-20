const std = @import("std");

pub fn build(b: *std.Build) void {
    const web = b.step("web", "Build the static site in zig-out/web");
    const optimize = b.standardOptimizeOption(.{});
    const web_target = b.resolveTargetQuery(.{
        .cpu_arch = .wasm32,
        .os_tag = .freestanding,
        .cpu_features_add = std.Target.wasm.featureSet(&.{.simd128}),
    });
    // Use the standard option for explicit modes and preserve the CLI's
    // debug default. Browser rendering favours speed, the optional decoder size.
    const explicit = optimize != .debug or b.user_input_options.contains("optimize");
    for ([_]struct { name: []const u8, source: []const u8, mode: std.lang.Optimize }{
        .{ .name = "hascii", .source = "src/wasm.zig", .mode = .fast },
        .{ .name = "packed", .source = "src/packed.zig", .mode = .small },
    }) |module| {
        const wasm = b.addExecutable(.{
            .name = module.name,
            .use_llvm = true,
            .root_module = b.createModule(.{
                .root_source_file = b.path(module.source),
                .strip = true,
                .target = web_target,
                .optimize = if (explicit) optimize else module.mode,
            }),
        });
        wasm.entry = .disabled;
        wasm.rdynamic = true;
        wasm.export_memory = true;
        const install_wasm = b.addInstallArtifact(wasm, .{
            .dest_dir = .{ .override = .{ .custom = "web" } },
        });
        web.dependOn(&install_wasm.step);
    }
    const assets = b.addInstallDirectory(.{
        .source_dir = b.path("web"),
        .install_dir = .prefix,
        .install_subdir = "web",
        .exclude_extensions = &.{"serve.mjs"},
    });
    web.dependOn(&assets.step);
    b.getInstallStep().dependOn(web);

    const serve = b.addSystemCommand(&.{ "node", "web/serve.mjs" });
    serve.setCwd(b.path("."));
    serve.addArg("zig-out/web");
    serve.addPassthruArgs();
    serve.step.dependOn(web);
    b.step("serve", "Build and open the local web app").dependOn(&serve.step);

    const test_step = b.step("test", "Test the renderer and font reader");
    const engine_tests = b.addTest(.{ .root_module = b.createModule(.{
        .root_source_file = b.path("src/tests.zig"),
        .target = b.graph.host,
    }) });
    test_step.dependOn(&b.addRunArtifact(engine_tests).step);

    const target = b.standardTargetOptions(.{});
    if (target.result.os.tag != .windows) return;
    const module = b.createModule(.{
        .root_source_file = b.path("src/main.zig"),
        .target = target,
        .optimize = optimize,
    });
    module.addAnonymousImport("pixel-palettes", .{ .root_source_file = b.path("web/pixel-palettes.json") });
    module.linkSystemLibrary("gdi32", .{});
    module.linkSystemLibrary("gdiplus", .{});

    const exe = b.addExecutable(.{
        .name = "hascii",
        .root_module = module,
    });
    b.installArtifact(exe);

    const run = b.addRunArtifact(exe);
    run.addPassthruArgs();
    b.step("run", "Render an image in the terminal").dependOn(&run.step);

    const tests = b.addTest(.{ .root_module = module });
    test_step.dependOn(&b.addRunArtifact(tests).step);
}
