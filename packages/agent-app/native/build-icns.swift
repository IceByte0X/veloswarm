import AppKit
import CoreGraphics
import Foundation

// ============================================================================
// Synapse Agent — Flagship macOS Tahoe Liquid Glass App Icon (.icns) Builder
// Display-P3 wide-gamut, Apple continuous-corner squircle, monolithic sculpted
// translucent glass Synapse-S neural bridge emblem + central faceted spark.
// ============================================================================

let p3 = CGColorSpace(name: CGColorSpace.displayP3) ?? CGColorSpaceCreateDeviceRGB()

func p3Color(_ r: CGFloat, _ g: CGFloat, _ b: CGFloat, _ a: CGFloat = 1.0) -> CGColor {
    CGColor(colorSpace: p3, components: [r, g, b, a])!
}

/// Authentic macOS continuous rounded-square silhouette matching Apple HIG icon grid
/// (flat straight edges blending smoothly into continuous superellipse corners).
func makeAppleIconSquircle(in rect: CGRect) -> CGPath {
    let x = rect.minX
    let y = rect.minY
    let w = rect.width
    let h = rect.height
    // Apple macOS Big Sur -> Tahoe icon corner curvature (~22.37% corner radius with continuous Bezier handles)
    let r = w * 0.224
    let c = r * 1.28195 // Continuous corner tangent extension factor

    let p = CGMutablePath()
    // Start top-left flat edge
    p.move(to: CGPoint(x: x + c, y: y + h))
    // Top edge -> top-right corner
    p.addLine(to: CGPoint(x: x + w - c, y: y + h))
    p.addCurve(
        to: CGPoint(x: x + w, y: y + h - c),
        control1: CGPoint(x: x + w - c * 0.42, y: y + h),
        control2: CGPoint(x: x + w, y: y + h - c * 0.42)
    )
    // Right edge -> bottom-right corner
    p.addLine(to: CGPoint(x: x + w, y: y + c))
    p.addCurve(
        to: CGPoint(x: x + w - c, y: y),
        control1: CGPoint(x: x + w, y: y + c * 0.42),
        control2: CGPoint(x: x + w - c * 0.42, y: y)
    )
    // Bottom edge -> bottom-left corner
    p.addLine(to: CGPoint(x: x + c, y: y))
    p.addCurve(
        to: CGPoint(x: x, y: y + c),
        control1: CGPoint(x: x + c * 0.42, y: y),
        control2: CGPoint(x: x, y: y + c * 0.42)
    )
    // Left edge -> top-left corner
    p.addLine(to: CGPoint(x: x, y: y + h - c))
    p.addCurve(
        to: CGPoint(x: x + c, y: y + h),
        control1: CGPoint(x: x, y: y + h - c * 0.42),
        control2: CGPoint(x: x + c * 0.42, y: y + h)
    )
    p.closeSubpath()
    return p
}

func drawRadialGlow(
    _ ctx: CGContext,
    center: CGPoint,
    radius: CGFloat,
    colors: [CGColor],
    locations: [CGFloat]
) {
    guard let grad = CGGradient(colorsSpace: p3, colors: colors as CFArray, locations: locations) else {
        return
    }
    ctx.drawRadialGradient(
        grad,
        startCenter: center,
        startRadius: 0,
        endCenter: center,
        endRadius: radius,
        options: [.drawsAfterEndLocation]
    )
}

/// Draws a sleek architectural faceted 4-point star prism (crisp modern AI spark).
func makeStarPrismPath(center: CGPoint, outerRadius: CGFloat, innerRadius: CGFloat) -> CGPath {
    let p = CGMutablePath()
    let top = CGPoint(x: center.x, y: center.y + outerRadius)
    let right = CGPoint(x: center.x + outerRadius, y: center.y)
    let bottom = CGPoint(x: center.x, y: center.y - outerRadius)
    let left = CGPoint(x: center.x - outerRadius, y: center.y)
    let ctrl = innerRadius * 1.15

    p.move(to: top)
    p.addQuadCurve(to: right, control: CGPoint(x: center.x + ctrl, y: center.y + ctrl))
    p.addQuadCurve(to: bottom, control: CGPoint(x: center.x + ctrl, y: center.y - ctrl))
    p.addQuadCurve(to: left, control: CGPoint(x: center.x - ctrl, y: center.y - ctrl))
    p.addQuadCurve(to: top, control: CGPoint(x: center.x - ctrl, y: center.y + ctrl))
    p.closeSubpath()
    return p
}

/// Builds one sculpted tapered Liquid Glass wing/petal forming half of the symmetrical Synapse S-Bridge.
/// Mirror-rotating by 180 deg around (512, 512) creates the twin interlocking neural ribbon.
func makeUpperSynapseArcPath() -> CGPath {
    let p = CGMutablePath()
    // Outer sweeping crest from center-left curving boldly up and over to upper-right luminous apex
    p.move(to: CGPoint(x: 354, y: 500))
    p.addCurve(
        to: CGPoint(x: 562, y: 742),
        control1: CGPoint(x: 348, y: 656),
        control2: CGPoint(x: 446, y: 748)
    )
    p.addCurve(
        to: CGPoint(x: 724, y: 658),
        control1: CGPoint(x: 642, y: 738),
        control2: CGPoint(x: 702, y: 706)
    )
    // Sleek rounded apex cap
    p.addCurve(
        to: CGPoint(x: 694, y: 586),
        control1: CGPoint(x: 742, y: 622),
        control2: CGPoint(x: 728, y: 590)
    )
    // Inner sleek return curve flowing cleanly toward center nexus
    p.addCurve(
        to: CGPoint(x: 548, y: 642),
        control1: CGPoint(x: 652, y: 632),
        control2: CGPoint(x: 604, y: 646)
    )
    p.addCurve(
        to: CGPoint(x: 446, y: 522),
        control1: CGPoint(x: 478, y: 636),
        control2: CGPoint(x: 446, y: 584)
    )
    // Smooth tapered junction into the central bridge
    p.addCurve(
        to: CGPoint(x: 354, y: 500),
        control1: CGPoint(x: 446, y: 476),
        control2: CGPoint(x: 358, y: 468)
    )
    p.closeSubpath()
    return p
}

/// Creates a 180-degree rotated copy of `path` around (512, 512).
func rotatePath180(_ path: CGPath, around center: CGPoint) -> CGPath {
    var t = CGAffineTransform(translationX: center.x, y: center.y)
        .rotated(by: .pi)
        .translatedBy(x: -center.x, y: -center.y)
    return path.copy(using: &t) ?? path
}

func drawSculptedGlassWing(
    _ ctx: CGContext,
    path: CGPath,
    gradStart: CGPoint,
    gradEnd: CGPoint,
    colors: [CGColor],
    locations: [CGFloat],
    glowColor: CGColor
) {
    // 1. Soft atmospheric shadow & luminous under-glow
    ctx.saveGState()
    ctx.setShadow(offset: CGSize(width: 0, height: -14), blur: 34, color: p3Color(0.02, 0.03, 0.14, 0.52))
    ctx.addPath(path)
    ctx.setFillColor(p3Color(0.20, 0.25, 0.65, 0.25))
    ctx.fillPath()
    ctx.restoreGState()

    ctx.saveGState()
    ctx.setShadow(offset: .zero, blur: 28, color: glowColor)
    ctx.addPath(path)
    ctx.setFillColor(p3Color(0.55, 0.72, 1.0, 0.20))
    ctx.fillPath()
    ctx.restoreGState()

    // 2. Silky monolithic frosted Liquid Glass gradient fill
    ctx.saveGState()
    ctx.addPath(path)
    ctx.clip()

    if let grad = CGGradient(colorsSpace: p3, colors: colors as CFArray, locations: locations) {
        ctx.drawLinearGradient(
            grad,
            start: gradStart,
            end: gradEnd,
            options: [.drawsBeforeStartLocation, .drawsAfterEndLocation]
        )
    }

    // Subtle upper specular satin glaze across top surface
    if let glaze = CGGradient(
        colorsSpace: p3,
        colors: [p3Color(1.0, 1.0, 1.0, 0.42), p3Color(1.0, 1.0, 1.0, 0.0)] as CFArray,
        locations: [0.0, 1.0]
    ) {
        ctx.drawLinearGradient(
            glaze,
            start: CGPoint(x: gradStart.x, y: max(gradStart.y, gradEnd.y) + 40),
            end: CGPoint(x: gradEnd.x, y: min(gradStart.y, gradEnd.y) - 20),
            options: []
        )
    }

    ctx.restoreGState()

    // 3. Razor-clean 2.5px Liquid Glass optical edge catchlight
    ctx.saveGState()
    let edgeStroke = path.copy(strokingWithWidth: 3.0, lineCap: .round, lineJoin: .round, miterLimit: 4)
    ctx.addPath(edgeStroke)
    ctx.clip()
    if let rimGrad = CGGradient(
        colorsSpace: p3,
        colors: [
            p3Color(1.0, 1.0, 1.0, 0.92),
            p3Color(0.82, 0.94, 1.0, 0.46),
            p3Color(0.56, 0.62, 1.0, 0.22),
        ] as CFArray,
        locations: [0.0, 0.55, 1.0]
    ) {
        ctx.drawLinearGradient(
            rimGrad,
            start: CGPoint(x: 340, y: 760),
            end: CGPoint(x: 720, y: 280),
            options: [.drawsBeforeStartLocation, .drawsAfterEndLocation]
        )
    }
    ctx.restoreGState()
}

func renderMasterIcon1024(customSourcePath: String?) -> CGImage {
    let size = 1024
    let ctx = CGContext(
        data: nil,
        width: size,
        height: size,
        bitsPerComponent: 8,
        bytesPerRow: 0,
        space: p3,
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    )!

    ctx.setAllowsAntialiasing(true)
    ctx.setShouldAntialias(true)
    ctx.interpolationQuality = .high

    // Authentic Apple HIG macOS Icon grid: 824x824 centered in 1024x1024
    let tileRect = CGRect(x: 100, y: 100, width: 824, height: 824)
    let squircle = makeAppleIconSquircle(in: tileRect)

    // 1. Soft macOS Dock ambient shadow
    ctx.saveGState()
    ctx.setShadow(offset: CGSize(width: 0, height: -15), blur: 30, color: p3Color(0.01, 0.02, 0.10, 0.46))
    ctx.addPath(squircle)
    ctx.setFillColor(p3Color(0.04, 0.06, 0.16, 1.0))
    ctx.fillPath()
    ctx.restoreGState()

    // 2. Clip to Apple continuous squircle
    ctx.saveGState()
    ctx.addPath(squircle)
    ctx.clip()

    if let srcPath = customSourcePath,
       FileManager.default.fileExists(atPath: srcPath),
       let nsImg = NSImage(contentsOfFile: srcPath),
       let cgImg = nsImg.cgImage(forProposedRect: nil, context: nil, hints: nil) {
        ctx.draw(cgImg, in: tileRect)
    } else {
        // Deep Obsidian-Midnight Sapphire Base Gradient (Display-P3)
        if let bgGrad = CGGradient(
            colorsSpace: p3,
            colors: [
                p3Color(0.048, 0.068, 0.180, 1.0),
                p3Color(0.088, 0.112, 0.315, 1.0),
                p3Color(0.120, 0.084, 0.305, 1.0),
                p3Color(0.032, 0.095, 0.220, 1.0),
            ] as CFArray,
            locations: [0.0, 0.36, 0.72, 1.0]
        ) {
            ctx.drawLinearGradient(
                bgGrad,
                start: CGPoint(x: 140, y: 924),
                end: CGPoint(x: 880, y: 100),
                options: [.drawsBeforeStartLocation, .drawsAfterEndLocation]
            )
        }

        // Velvety cinematic Aurora Atmospheric Light (wide smooth falloff, zero blotches)
        drawRadialGlow(
            ctx,
            center: CGPoint(x: 260, y: 810),
            radius: 620,
            colors: [p3Color(0.38, 0.42, 0.98, 0.54), p3Color(0.32, 0.28, 0.88, 0.14), p3Color(0, 0, 0, 0)],
            locations: [0.0, 0.48, 1.0]
        )
        drawRadialGlow(
            ctx,
            center: CGPoint(x: 800, y: 730),
            radius: 560,
            colors: [p3Color(0.58, 0.32, 0.98, 0.44), p3Color(0.45, 0.20, 0.88, 0.10), p3Color(0, 0, 0, 0)],
            locations: [0.0, 0.52, 1.0]
        )
        drawRadialGlow(
            ctx,
            center: CGPoint(x: 780, y: 210),
            radius: 580,
            colors: [p3Color(0.12, 0.78, 0.96, 0.44), p3Color(0.14, 0.48, 0.92, 0.10), p3Color(0, 0, 0, 0)],
            locations: [0.0, 0.54, 1.0]
        )

        // Central luminous optical backlight behind the Synapse emblem
        drawRadialGlow(
            ctx,
            center: CGPoint(x: 512, y: 512),
            radius: 340,
            colors: [p3Color(0.46, 0.64, 1.0, 0.36), p3Color(0.34, 0.36, 0.96, 0.10), p3Color(0, 0, 0, 0)],
            locations: [0.0, 0.55, 1.0]
        )

        // Subtle curved top Liquid Glass specular reflection
        ctx.saveGState()
        ctx.addEllipse(in: CGRect(x: -40, y: 600, width: 1104, height: 520))
        ctx.clip()
        if let domeGrad = CGGradient(
            colorsSpace: p3,
            colors: [p3Color(1.0, 1.0, 1.0, 0.18), p3Color(0.88, 0.94, 1.0, 0.02), p3Color(1.0, 1.0, 1.0, 0.0)] as CFArray,
            locations: [0.0, 0.58, 1.0]
        ) {
            ctx.drawLinearGradient(
                domeGrad,
                start: CGPoint(x: 512, y: 924),
                end: CGPoint(x: 512, y: 600),
                options: []
            )
        }
        ctx.restoreGState()

        // Ultra-subtle frosted concentric precision ring
        ctx.saveGState()
        let ringRect = CGRect(x: 244, y: 244, width: 536, height: 536)
        ctx.addEllipse(in: ringRect)
        ctx.setLineWidth(2.0)
        ctx.setStrokeColor(p3Color(0.85, 0.93, 1.0, 0.12))
        ctx.strokePath()
        ctx.restoreGState()

        // Subtle luminous atmospheric accents tucked cleanly behind the two wing tips
        drawRadialGlow(
            ctx,
            center: CGPoint(x: 682, y: 626),
            radius: 130,
            colors: [p3Color(0.24, 0.86, 1.0, 0.34), p3Color(0, 0, 0, 0)],
            locations: [0.0, 1.0]
        )
        drawRadialGlow(
            ctx,
            center: CGPoint(x: 342, y: 398),
            radius: 130,
            colors: [p3Color(0.72, 0.46, 1.0, 0.32), p3Color(0, 0, 0, 0)],
            locations: [0.0, 1.0]
        )

        // ====================================================================
        // Monolithic Sculpted Liquid Glass "Synapse S-Bridge" Twin Wings
        // ====================================================================
        let center = CGPoint(x: 512, y: 512)
        let upperWing = makeUpperSynapseArcPath()
        let lowerWing = rotatePath180(upperWing, around: center)

        // Lower-left Wing (Frosted Lavender -> Periwinkle -> Pearl White)
        drawSculptedGlassWing(
            ctx,
            path: lowerWing,
            gradStart: CGPoint(x: 310, y: 310),
            gradEnd: CGPoint(x: 670, y: 525),
            colors: [
                p3Color(0.76, 0.54, 1.0, 0.94),
                p3Color(0.62, 0.66, 1.0, 0.96),
                p3Color(0.86, 0.90, 1.0, 0.98),
                p3Color(0.98, 0.99, 1.0, 0.99),
            ],
            locations: [0.0, 0.40, 0.78, 1.0],
            glowColor: p3Color(0.64, 0.42, 1.0, 0.54)
        )

        // Upper-right Wing (Pearl White -> Ice Sky -> Aurora Cyan)
        drawSculptedGlassWing(
            ctx,
            path: upperWing,
            gradStart: CGPoint(x: 350, y: 520),
            gradEnd: CGPoint(x: 725, y: 690),
            colors: [
                p3Color(0.98, 0.99, 1.0, 0.99),
                p3Color(0.82, 0.95, 1.0, 0.97),
                p3Color(0.36, 0.86, 1.0, 0.95),
                p3Color(0.22, 0.68, 0.99, 0.94),
            ],
            locations: [0.0, 0.35, 0.72, 1.0],
            glowColor: p3Color(0.20, 0.80, 1.0, 0.58)
        )

        // ====================================================================
        // Central Radiant 4-Point Faceted Crystal Spark (Focal Identity Core)
        // ====================================================================
        drawRadialGlow(
            ctx,
            center: center,
            radius: 175,
            colors: [p3Color(1.0, 1.0, 1.0, 0.58), p3Color(0.56, 0.78, 1.0, 0.22), p3Color(0, 0, 0, 0)],
            locations: [0.0, 0.46, 1.0]
        )

        let starPath = makeStarPrismPath(center: center, outerRadius: 112, innerRadius: 24)
        ctx.saveGState()
        ctx.setShadow(offset: CGSize(width: 0, height: -4), blur: 24, color: p3Color(0.46, 0.82, 1.0, 0.90))
        ctx.addPath(starPath)
        ctx.setFillColor(p3Color(1.0, 1.0, 1.0, 1.0))
        ctx.fillPath()
        ctx.restoreGState()

        // Crisp pearlescent facet shading inside the star prism
        ctx.saveGState()
        ctx.addPath(starPath)
        ctx.clip()
        if let starGrad = CGGradient(
            colorsSpace: p3,
            colors: [
                p3Color(1.0, 1.0, 1.0, 1.0),
                p3Color(0.92, 0.97, 1.0, 1.0),
                p3Color(0.76, 0.88, 1.0, 1.0),
            ] as CFArray,
            locations: [0.0, 0.55, 1.0]
        ) {
            ctx.drawLinearGradient(
                starGrad,
                start: CGPoint(x: center.x - 60, y: center.y + 110),
                end: CGPoint(x: center.x + 60, y: center.y - 110),
                options: []
            )
        }
        ctx.restoreGState()

        // Twin mini companion micro-sparks (upper-left & lower-right counterbalance)
        for (pt, rad) in [(CGPoint(x: 314, y: 696), CGFloat(26)), (CGPoint(x: 710, y: 328), CGFloat(22))] {
            let mini = makeStarPrismPath(center: pt, outerRadius: rad, innerRadius: rad * 0.24)
            ctx.saveGState()
            ctx.setShadow(offset: .zero, blur: 10, color: p3Color(0.76, 0.90, 1.0, 0.85))
            ctx.addPath(mini)
            ctx.setFillColor(p3Color(0.95, 0.98, 1.0, 0.90))
            ctx.fillPath()
            ctx.restoreGState()
        }
    }

    // 3. Apple HIG Continuous Perimeter Rim (subtle hairline for custom artwork; richer bevel for procedural glass)
    let isCustomArt = (customSourcePath != nil && FileManager.default.fileExists(atPath: customSourcePath!))
    let rimPath = makeAppleIconSquircle(in: tileRect.insetBy(dx: isCustomArt ? 1.5 : 2.0, dy: isCustomArt ? 1.5 : 2.0))
    let rimStroke = rimPath.copy(strokingWithWidth: isCustomArt ? 2.2 : 4.5, lineCap: .round, lineJoin: .round, miterLimit: 4)
    ctx.saveGState()
    ctx.addPath(rimStroke)
    ctx.clip()
    let rimColors: [CGColor] = isCustomArt
        ? [
            p3Color(1.0, 1.0, 1.0, 0.24),
            p3Color(0.88, 0.92, 1.0, 0.06),
            p3Color(0.55, 0.62, 0.78, 0.12),
        ]
        : [
            p3Color(1.0, 1.0, 1.0, 0.72),
            p3Color(0.84, 0.90, 1.0, 0.20),
            p3Color(0.38, 0.84, 1.0, 0.40),
        ]
    if let rimGrad = CGGradient(
        colorsSpace: p3,
        colors: rimColors as CFArray,
        locations: [0.0, 0.52, 1.0]
    ) {
        ctx.drawLinearGradient(
            rimGrad,
            start: CGPoint(x: 140, y: 924),
            end: CGPoint(x: 884, y: 100),
            options: [.drawsBeforeStartLocation, .drawsAfterEndLocation]
        )
    }
    ctx.restoreGState()

    ctx.restoreGState()

    return ctx.makeImage()!
}

func savePNG(_ image: CGImage, size: Int, to url: URL) throws {
    let ctx = CGContext(
        data: nil,
        width: size,
        height: size,
        bitsPerComponent: 8,
        bytesPerRow: 0,
        space: p3,
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    )!
    ctx.interpolationQuality = .high
    ctx.draw(image, in: CGRect(x: 0, y: 0, width: size, height: size))
    guard let scaled = ctx.makeImage() else {
        throw NSError(domain: "BuildIcns", code: 1, userInfo: [NSLocalizedDescriptionKey: "Failed to scale image"])
    }
    let rep = NSBitmapImageRep(cgImage: scaled)
    guard let pngData = rep.representation(using: .png, properties: [:]) else {
        throw NSError(domain: "BuildIcns", code: 2, userInfo: [NSLocalizedDescriptionKey: "Failed to encode PNG"])
    }
    try pngData.write(to: url)
}

// CLI: build-icns <out.icns> <out-512.png> [optional-custom-source.png]
let args = CommandLine.arguments
guard args.count >= 3 else {
    fputs("Usage: build-icns <out.icns> <out-512.png> [custom-source.png]\n", stderr)
    exit(1)
}

let outIcnsURL = URL(fileURLWithPath: args[1])
let outPngURL = URL(fileURLWithPath: args[2])
let customSource = args.count >= 4 && !args[3].isEmpty ? args[3] : nil

let fm = FileManager.default
try fm.createDirectory(at: outIcnsURL.deletingLastPathComponent(), withIntermediateDirectories: true)
try fm.createDirectory(at: outPngURL.deletingLastPathComponent(), withIntermediateDirectories: true)

let master = renderMasterIcon1024(customSourcePath: customSource)
try savePNG(master, size: 512, to: outPngURL)

let tmpDir = fm.temporaryDirectory.appendingPathComponent("synapse-iconset-\(UUID().uuidString).iconset")
try fm.createDirectory(at: tmpDir, withIntermediateDirectories: true)
defer { try? fm.removeItem(at: tmpDir) }

let iconSpecs: [(String, Int)] = [
    ("icon_16x16.png", 16),
    ("icon_16x16@2x.png", 32),
    ("icon_32x32.png", 32),
    ("icon_32x32@2x.png", 64),
    ("icon_128x128.png", 128),
    ("icon_128x128@2x.png", 256),
    ("icon_256x256.png", 256),
    ("icon_256x256@2x.png", 512),
    ("icon_512x512.png", 512),
    ("icon_512x512@2x.png", 1024),
]

for (name, px) in iconSpecs {
    try savePNG(master, size: px, to: tmpDir.appendingPathComponent(name))
}

let proc = Process()
proc.executableURL = URL(fileURLWithPath: "/usr/bin/iconutil")
proc.arguments = ["-c", "icns", tmpDir.path, "-o", outIcnsURL.path]
try proc.run()
proc.waitUntilExit()

if proc.terminationStatus != 0 {
    fputs("iconutil failed with status \(proc.terminationStatus)\n", stderr)
    exit(proc.terminationStatus)
}

print("Generated macOS Display-P3 Liquid Glass AppIcon.icns (\(outIcnsURL.path)) + 512px PNG (\(outPngURL.path))")
