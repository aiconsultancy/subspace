# /// script
# requires-python = ">=3.11"
# dependencies = ["Pillow==13.0.0"]
# ///
"""Place each iPhone capture beside its iPad capture and write a Capn spec per screen.

Capn takes one panel or a same-size before/after pair, so each screen is one panel.
Run from the repository root:
  uv run subspace-ios/docs/changes/ios-pairing-ui/evidence/after/pair.py subspace-ios/docs/changes/ios-pairing-ui/evidence/after
  uv run tools/capn/capn.py <evidence>/<shot>.json <evidence>/card-<shot>.png
"""
import json
import sys
from pathlib import Path

from PIL import Image

EVIDENCE = Path(sys.argv[1])
SHOTS = {
    "pairing-unpaired": ("Pairing: unpaired start", "The pairing screen offers Scan QR code and Paste link."),
    "pairing-external-link": ("Pairing: external link awaiting Pair", "A link opened from outside the app shows its full origin and waits for an in-app Pair tap."),
    "pairing-countdown": ("Pairing: reading the profile", "While the profile is fetched, the card shows the link's countdown and Cancel."),
    "pairing-recovery": ("Pairing: recovery", "When the budget runs out, the pending identity is kept; the card offers Check again and, once an administrator has confirmed, a new link."),
    "pairing-certificate": ("Pairing: certificate advice", "A pinned link whose servers omit the private root names that cause and says a new link will not help."),
    "pairing-storage-error": ("Pairing: storage error", "When the pending record cannot be read, the app starts no new pairing that might overwrite it and offers Try again or, behind a confirmation, Remove pairing data."),
    "shell-replacement-banner": ("Paired shell: failed replacement", "A replacement the deployment refused returns to the paired shell, where its notice stays until dismissed."),
    "shell-pending-replacement": ("Paired shell: replacement pending", "While a replacement is pending, the paired shell, Settings and Unpair stay reachable; View returns to the pending pairing."),
    "settings-paired": ("Settings while paired", "Settings shows the member, deployment, trust and key storage, and offers Unpair."),
}
GAP = 48

for shot, (title, description) in SHOTS.items():
    phone = Image.open(EVIDENCE / f"iphone-{shot}.png").convert("RGB")
    pad = Image.open(EVIDENCE / f"ipad-{shot}.png").convert("RGB")
    height = pad.height
    phone = phone.resize((round(phone.width * height / phone.height), height), Image.LANCZOS)
    canvas = Image.new("RGB", (phone.width + GAP + pad.width, height), "#212730")
    canvas.paste(phone, (0, 0))
    canvas.paste(pad, (phone.width + GAP, 0))
    canvas.save(EVIDENCE / f"pair-{shot}.png", optimize=True)
    spec = {
        "title": title,
        "description": f"{description} iPhone (left) and iPad in landscape (right), dark appearance, fixture data only.",
        "background": "#212730",
        "panels": [{"image": f"pair-{shot}.png"}],
    }
    (EVIDENCE / f"{shot}.json").write_text(json.dumps(spec, indent=2) + "\n")
