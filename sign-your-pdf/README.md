# Sign Your PDF

A small local program for signing PDFs. It runs on your own computer and opens in the browser; nothing gets uploaded.

- Place **signatures** and **text fields** (plus a one-click **date**) on any page, then move and resize them
- **Saved signatures**: create one once, and it's there next time
- **Sign with your finger on the touchpad**: the touchpad works like a sheet of paper. Where you touch is where the pen goes, and you just touch it, no pressing or clicking
- Works with a mouse, pen or touchscreen too

## Install

1. Copy this whole `sign-your-pdf` folder to wherever you want it, e.g. `C:\Users\<you>\Desktop\Sign Your PDF`.
2. Double-click **`Start Sign Your PDF.bat`**.

There's nothing else to install. The engine is compiled on start by the C# compiler built into Windows (via Windows PowerShell). A console window opens and your browser shows the app. **Keep the console window open while you work**; closing it (or the ⏻ button in the app) quits.

Tip: right-click the `.bat` → *Send to → Desktop (create shortcut)*.

## Signing with the touchpad

1. Click **+ New signature**. The *Touchpad* tab is selected if a Windows Precision Touchpad was found.
2. Click **"Click here to start"**. The mouse cursor disappears (the browser locks it), so your finger can't click anything by accident.
3. Sign with **one finger** on the touchpad. The whole touchpad surface is mapped onto the sheet, so start roughly where you would on paper.
4. **Enter** saves · **Backspace** undoes the last stroke · **Del** clears · **Esc** pauses.

The signature is then ready to place: click on the PDF page where it belongs.

## Editing a PDF

| Action | How |
|---|---|
| Open | *Open PDF*, `Ctrl+O`, or drag a file onto the window |
| Place signature / text / date | Click it in the sidebar, then click on the page |
| Move | Drag, or the arrow keys (`Shift` for bigger steps) |
| Resize | Drag the small square at the bottom-right corner |
| Edit text | Double-click it (or select it and press `Enter`) |
| Remove | The red × button, or `Del` |
| Save | *Save PDF* or `Ctrl+S`. In Chrome/Edge you choose where to save; otherwise it goes to Downloads as `<name> (signed).pdf` |

The original file is never changed.

## Where things are stored

- Saved signatures: `data\signatures\*.json` next to the program (one file per signature, holding a transparent PNG). Delete the folder to remove all of them.
- The server only listens on `127.0.0.1`, and it refuses requests from other websites.

## Troubleshooting

- **"Touchpad signing is not available"**: the touchpad has to be a *Windows Precision Touchpad* (Settings → Bluetooth & devices → Touchpad says "Your PC has a precision touchpad"). Without one, use the *Mouse, pen or touchscreen* tab.
- **Three-finger gestures** (switching apps etc.) are still handled by Windows; sign with one finger.
- **The window flashes and closes / compile error**: run `engine\start.ps1` from a PowerShell window to see the full message.

## Structure

```
Start Sign Your PDF.bat   launcher
engine/start.ps1          compiles + starts the engine
engine/SignYourPdf.cs     local HTTP server, signature storage, touchpad reader (Raw Input / HID)
app/                      the browser app (pdf.js renders, pdf-lib writes the PDF)
```
