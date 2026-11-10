import qrcode

# The data or URL you want to encode
data = "https://localhost:3000/ar?station=origin_lobby_01"

# Create QR code instance
qr = qrcode.QRCode(
    version=1,
    box_size=10,
    border=5,
    error_correction=qrcode.constants.ERROR_CORRECT_M,
)

qr.add_data(data)
qr.make(fit=True)

# Generate image and save
img = qr.make_image(fill_color="black", back_color="white")
img.save("qrcode_to_print.png")

print("QR code saved as qrcode_to_print.png")
