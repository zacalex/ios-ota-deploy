import CoreGraphics
import CoreImage
import Foundation
import ImageIO
import UniformTypeIdentifiers

guard CommandLine.arguments.count == 3 else {
    fputs("Usage: swift make_qr.swift <url> <output.png>\n", stderr)
    exit(1)
}

let text = CommandLine.arguments[1]
let outputPath = CommandLine.arguments[2]

guard let data = text.data(using: .utf8),
      let filter = CIFilter(name: "CIQRCodeGenerator") else {
    fputs("Failed to initialize QR generator.\n", stderr)
    exit(1)
}

filter.setValue(data, forKey: "inputMessage")
filter.setValue("M", forKey: "inputCorrectionLevel")

guard let ciImage = filter.outputImage else {
    fputs("Failed to generate QR CIImage.\n", stderr)
    exit(1)
}

let ciContext = CIContext()
guard let rawCG = ciContext.createCGImage(ciImage, from: ciImage.extent) else {
    fputs("Failed to render raw QR bitmap.\n", stderr)
    exit(1)
}

let targetSize = 512
let quietZone = 32
let drawSize = targetSize - quietZone * 2
let colorSpace = CGColorSpaceCreateDeviceRGB()

guard let ctx = CGContext(
    data: nil,
    width: targetSize,
    height: targetSize,
    bitsPerComponent: 8,
    bytesPerRow: 0,
    space: colorSpace,
    bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue
) else {
    fputs("Failed to create CGContext.\n", stderr)
    exit(1)
}

ctx.setFillColor(red: 1, green: 1, blue: 1, alpha: 1)
ctx.fill(CGRect(x: 0, y: 0, width: targetSize, height: targetSize))
ctx.interpolationQuality = .none
ctx.draw(rawCG, in: CGRect(x: quietZone, y: quietZone, width: drawSize, height: drawSize))

guard let finalCG = ctx.makeImage() else {
    fputs("Failed to create final QR image.\n", stderr)
    exit(1)
}

let url = URL(fileURLWithPath: outputPath)
guard let dest = CGImageDestinationCreateWithURL(url as CFURL, UTType.png.identifier as CFString, 1, nil) else {
    fputs("Failed to create PNG destination at \(outputPath)\n", stderr)
    exit(1)
}

CGImageDestinationAddImage(dest, finalCG, nil)
guard CGImageDestinationFinalize(dest) else {
    fputs("Failed to write PNG to \(outputPath)\n", stderr)
    exit(1)
}
