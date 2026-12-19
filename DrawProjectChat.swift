// From this directory, run /usr/bin/swift DrawProjectChat.swift.
// Coordinates use a 1024-unit top-left artboard. All sizes are drawn directly.
import Foundation
import CoreGraphics
import ImageIO
import UniformTypeIdentifiers

let rgb = CGColorSpace(name: CGColorSpace.sRGB)!
func color(_ hex: Int, _ opacity: CGFloat = 1) -> CGColor {
    let channels = [16, 8, 0].map { CGFloat((hex >> $0) & 255) / 255 }
    return CGColor(colorSpace: rgb, components: channels + [opacity])!
}
func gradient(_ stops: [CGColor], _ locations: [CGFloat]? = nil) -> CGGradient {
    CGGradient(colorsSpace: rgb, colors: stops as CFArray, locations: locations)!
}
func point(_ x: CGFloat, _ y: CGFloat) -> CGPoint { CGPoint(x: x, y: y) }
func bitmap(_ w: Int, _ h: Int) -> CGContext {
    let g = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0, space: rgb,
                      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
    g.setShouldAntialias(true)
    g.setAllowsAntialiasing(true)
    return g
}
func png(_ img: CGImage, _ dest: URL) {
    let encoded = NSMutableData()
    let writer = CGImageDestinationCreateWithData(encoded, UTType.png.identifier as CFString, 1, nil)!
    CGImageDestinationAddImage(writer, img, nil)
    precondition(CGImageDestinationFinalize(writer))
    try! encoded.write(to: dest, options: .atomic)
}

func tile() -> CGPath {
    let p = CGMutablePath()
    p.move(to: point(392, 100))
    for turn in 0...3 {
        func t(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
            switch turn {
            case 0: return point(x, y)
            case 1: return point(1024-y, x)
            case 2: return point(1024-x, 1024-y)
            default: return point(y, 1024-x)
            }
        }
        p.addLine(to: t(632, 100))
        p.addCurve(to: t(822, 132), control1: t(727, 100), control2: t(777, 107))
        p.addCurve(to: t(892, 202), control1: t(853, 149), control2: t(875, 171))
        p.addCurve(to: t(924, 392), control1: t(917, 247), control2: t(924, 297))
    }
    p.closeSubpath()
    return p
}
func bubble() -> CGPath {
    let p = CGMutablePath()
    p.move(to: point(391, 247))
    p.addLine(to: point(633, 247))
    p.addCurve(to: point(816, 430), control1: point(762, 247), control2: point(816, 301))
    p.addLine(to: point(816, 517))
    p.addCurve(to: point(633, 700), control1: point(816, 646), control2: point(762, 700))
    p.addLine(to: point(487, 700))
    p.addCurve(to: point(447, 713), control1: point(470, 700), control2: point(462, 703))
    p.addLine(to: point(344, 783))
    p.addCurve(to: point(307, 762), control1: point(327, 795), control2: point(307, 784))
    p.addLine(to: point(307, 697))
    p.addCurve(to: point(290, 669), control1: point(307, 682), control2: point(304, 678))
    p.addCurve(to: point(208, 517), control1: point(229, 634), control2: point(208, 586))
    p.addLine(to: point(208, 430))
    p.addCurve(to: point(391, 247), control1: point(208, 301), control2: point(262, 247))
    p.closeSubpath()
    return p
}
func logo(_ side: Int) -> CGImage {
    let g = bitmap(side, side)
    let small = side <= 32
    // Snap the tile to a 1 px / 2 px margin and keep the fork legible in Finder.
    let scale = small ? CGFloat(side) * 0.875 / 824 : CGFloat(side) / 1024
    let margin = CGFloat(side)/2 - 512*scale
    g.translateBy(x: margin, y: CGFloat(side)-margin)
    g.scaleBy(x: scale, y: -scale)
    func clip(_ shape: CGPath, _ operation: () -> Void) {
        g.saveGState()
        g.addPath(shape)
        g.clip()
        operation()
        g.restoreGState()
    }
    func cast(_ shape: CGPath, _ y: CGFloat, _ blur: CGFloat, _ c: CGColor, _ surface: CGColor) {
        g.saveGState()
        g.setShadow(offset: CGSize(width:0, height: -y*scale), blur:blur*scale, color:c)
        g.setFillColor(surface)
        g.addPath(shape)
        g.fillPath()
        g.restoreGState()
    }
    func field(_ shading: CGGradient, _ a: CGPoint, _ b: CGPoint) {
        g.drawLinearGradient(shading, start:a, end:b, options:[.drawsBeforeStartLocation, .drawsAfterEndLocation])
    }
    func bloom(_ center: CGPoint, _ r: CGFloat, _ hex: Int, _ opacity: CGFloat) {
        let shading = gradient([color(hex, opacity), color(hex, 0)])
        g.drawRadialGradient(shading, startCenter:center, startRadius:0, endCenter:center, endRadius:r, options:[])
    }
    let base = tile()
    cast(base, 13, 23, color(0x141126, 0.27), color(0x3033ad))
    clip(base) {
        field(gradient([color(0x138bdb),color(0x2855db),color(0x3335ac),color(0x252067)],
                       [0, 0.41, 0.75, 1]), point(422, 100), point(582, 924))
        bloom(point(221, 126), 620, 0x31f3ff, 0.74)
        bloom(point(896, 417), 550, 0xaf65ff, 0.66)
        bloom(point(154, 789), 500, 0x0194ff, 0.59)
        if !small {
            g.setLineWidth(12)
            g.addPath(base)
            g.replacePathWithStrokedPath()
            g.clip()
            field(gradient([color(0xffffff, 0.53), color(0xeffdff, 0.13), color(0x1f0e72, 0.42)]),
                  point(512,100), point(512,924))
        }
    }
    let face = bubble()
    var shift = CGAffineTransform(translationX:0, y:small ? 0 : 10)
    let bevel = face.copy(using: &shift)!
    cast(bevel, 28, 54, color(0x100933, 0.43), color(0xbdcbfc))
    if !small { cast(bevel, 5, 11, color(0x100836, 0.35), color(0xbdcbfc)) }
    clip(face) {
        field(gradient([color(0xffffff), color(0xfafbff), color(0xd9e7ff)], [0,0.57,1]), point(450, 282), point(571, 794))
        if !small {
            g.addPath(face)
            g.setStrokeColor(color(0xffffff,0.84))
            g.setLineWidth(7)
            g.strokePath()
        }
    }
    // A split route matching the map button in site/ui-icons.js.
    let route = CGMutablePath()
    let origin = point(small ? 365 : 358, 474)
    let high = point(small ? 660 : 649, 374), low = point(small ? 660 : 649, 574)
    for (endpoint, sign) in [(high,CGFloat(-1)), (low,CGFloat(1))] {
        route.move(to: origin)
        route.addLine(to: point(417,474))
        route.addCurve(to: point(587, 474+100*sign),
                       control1: point(502,474), control2: point(503,474+100*sign))
        route.addLine(to:endpoint)
    }
    let width: CGFloat = side <= 16 ? 60 : small ? 53 : 45
    let stroke = route.copy(strokingWithWidth: width, lineCap:.round, lineJoin:.round, miterLimit:2)
    clip(stroke) {
        field(gradient([color(0x1278dc), color(0x4238bb), color(0x6734ba)]), point(388,422), point(625,537))
    }
    func node(_ c: CGPoint, _ r: CGFloat, _ start: Int, _ end: Int, _ edge: Int) {
        let radius = r + (side <= 16 ? 13 : small ? 7 : 0)
        let dot = CGPath(ellipseIn:CGRect(x:c.x-radius, y:c.y-radius, width:radius*2, height:radius*2), transform:nil)
        cast(dot, 5, 9, color(0x142567,0.20), color(edge))
        clip(dot) {
            field(gradient([color(start), color(end)]), point(c.x-r*0.35,c.y-r), point(c.x+r*0.34,c.y+r))
            if !small {
                bloom(point(c.x-r*0.32,c.y-r*0.6),r,0xffffff,0.22)
                g.setLineWidth(5)
                g.addPath(dot)
                g.replacePathWithStrokedPath()
                g.clip()
                field(gradient([color(0xffffff,0.55), color(edge,0.42)]), point(c.x,c.y-r), point(c.x,c.y+r))
            }
        }
    }
    node(origin, 70, 0x229cff, 0x1244d2, 0x102ea7)
    node(high, 61, 0x1de3cc, 0x0587b4, 0x075e8e)
    node(low, 61, 0xc16bff, 0x7020de, 0x5027b4)
    return g.makeImage()!
}

let artifact = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
let scratch = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
let iconset = scratch.appendingPathComponent("ProjectChat.iconset")
try FileManager.default.createDirectory(at:iconset, withIntermediateDirectories:true)
defer { try? FileManager.default.removeItem(at:scratch) }
let sizes = [16,32,64,128,256,512,1024]
let artwork = Dictionary(uniqueKeysWithValues:sizes.map { ($0,logo($0)) })
for size in [16,32,128,256,512] {
    for scale in [1,2] {
        let name = "icon_\(size)x\(size)" + (scale == 2 ? "@2x" : "") + ".png"
        png(artwork[size*scale]!, iconset.appendingPathComponent(name))
    }
}
let convert = Process()
convert.executableURL = URL(fileURLWithPath:"/usr/bin/iconutil")
convert.arguments = ["-c","icns",iconset.path]
try convert.run()
convert.waitUntilExit()
precondition(convert.terminationStatus == 0)
let packed = try Data(contentsOf:scratch.appendingPathComponent("ProjectChat.icns"))
try packed.write(to:artifact.appendingPathComponent("ProjectChat.icns"), options:.atomic)
png(artwork[512]!, artifact.appendingPathComponent("ProjectChat.png"))
let preview = bitmap(672, 544)
for y in [0,272] {
    preview.setFillColor(color(y == 0 ? 0x181b24 : 0xf4f3f1))
    preview.fill(CGRect(x:0,y:y,width:672,height:272))
    for (x,size) in [(10,256),(288,128),(444,64),(552,32),(624,16)] {
        preview.draw(artwork[size]!,in:CGRect(x:x,y:y+136-size/2,width:size,height:size))
    }
}
png(preview.makeImage()!,artifact.appendingPathComponent("ProjectChat-sizes.png"))
print("Exported ProjectChat.icns (\(packed.count) bytes), ProjectChat.png and ProjectChat-sizes.png.")
