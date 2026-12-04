import AppKit

let destination = URL(fileURLWithPath: CommandLine.arguments[1])
try FileManager.default.createDirectory(at: destination, withIntermediateDirectories: true)
for (name, size) in [("icon_16x16",16),("icon_16x16@2x",32),("icon_32x32",32),("icon_32x32@2x",64),
                     ("icon_128x128",128),("icon_128x128@2x",256),("icon_256x256",256),
                     ("icon_256x256@2x",512),("icon_512x512",512),("icon_512x512@2x",1024)] {
    let space = CGColorSpaceCreateDeviceRGB()
    guard let context = CGContext(data: nil, width: size, height: size, bitsPerComponent: 8,
                                  bytesPerRow: size * 4, space: space,
                                  bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { fatalError("Icon context") }
    context.scaleBy(x: CGFloat(size) / 1024, y: CGFloat(size) / 1024)
    context.translateBy(x: 0, y: 1024)
    context.scaleBy(x: 1, y: -1)
    context.addPath(CGPath(roundedRect: CGRect(x: 64, y: 64, width: 896, height: 896),
                          cornerWidth: 216, cornerHeight: 216, transform: nil))
    context.saveGState()
    context.clip()
    let colors = [CGColor(red: 0.196, green: 0.306, blue: 0.263, alpha: 1),
                  CGColor(red: 0.094, green: 0.169, blue: 0.145, alpha: 1)] as CFArray
    let gradient = CGGradient(colorsSpace: space, colors: colors, locations: [0, 1])!
    context.drawLinearGradient(gradient, start: CGPoint(x: 512, y: 64), end: CGPoint(x: 512, y: 960), options: [])
    context.restoreGState()
    context.setStrokeColor(CGColor(red: 0.533, green: 0.631, blue: 0.541, alpha: 0.22))
    context.setLineWidth(3)
    context.addPath(CGPath(roundedRect: CGRect(x: 94, y: 94, width: 836, height: 836),
                          cornerWidth: 190, cornerHeight: 190, transform: nil))
    context.strokePath()
    let ribbon = CGMutablePath()
    ribbon.move(to: CGPoint(x: 690, y: 298))
    ribbon.addLine(to: CGPoint(x: 445, y: 298))
    ribbon.addCurve(to: CGPoint(x: 445, y: 494), control1: CGPoint(x: 284, y: 298), control2: CGPoint(x: 284, y: 494))
    ribbon.addLine(to: CGPoint(x: 579, y: 494))
    ribbon.addCurve(to: CGPoint(x: 579, y: 706), control1: CGPoint(x: 740, y: 494), control2: CGPoint(x: 740, y: 706))
    ribbon.addLine(to: CGPoint(x: 334, y: 706))
    context.setLineCap(.round)
    context.setStrokeColor(CGColor(red: 0.878, green: 0.773, blue: 0.557, alpha: 1))
    context.setLineWidth(88)
    context.addPath(ribbon); context.strokePath()
    context.setStrokeColor(CGColor(red: 0.98, green: 0.945, blue: 0.839, alpha: 0.28))
    context.setLineWidth(10)
    context.addPath(ribbon); context.strokePath()
    context.setFillColor(CGColor(red: 0.878, green: 0.773, blue: 0.557, alpha: 1))
    context.fillEllipse(in: CGRect(x: 701, y: 692, width: 28, height: 28))
    let bitmap = NSBitmapImageRep(cgImage: context.makeImage()!)
    try bitmap.representation(using: .png, properties: [:])!.write(to: destination.appendingPathComponent(name + ".png"))
}
