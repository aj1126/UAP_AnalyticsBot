# UAP AnalyticsBot: Installation & Usage Guide

The UAP AnalyticsBot is a local, Node-based CLI tool designed to scan a target directory, extract text and metadata, and serialize a comprehensive analytics report into JSON. 

The core execution pipeline operates entirely in **read-only mode**. It utilizes asynchronous data streams to process files without bottlenecking system memory, and it will strictly never modify, move, or delete your original source files.

## Prerequisites

Before installing the bot, ensure your system has the following dependencies installed:

1. **Node.js** (v22 or higher recommended)
2. **Git** (for cloning the repository)

## Installation

### Option 1: Automated Installation (Recommended for Windows)

Simply double-click the **`install.bat`** file at the root of the project directory.

Alternatively, open Windows PowerShell and run the following command to automatically verify/install Node.js and pull all required dependencies:

```powershell
Set-ExecutionPolicy Bypass -Scope Process -Force; .\setup.ps1
```

### Option 2: Manual Installation

Open Windows PowerShell and execute the following commands to clone the repository and install the required Node modules.

```powershell
# 1. Clone the repository to your local machine
git clone https://github.com/aj1126/UAP_AnalyticsBot.git

# 2. Navigate into the project directory
cd .\UAP_AnalyticsBot\

# 3. Install the required dependencies
npm install
```

## Running the Bot

### Option 1: Visual Web GUI (Recommended)

1. Double-click the **`gui.bat`** file in the root folder, or run `npm run gui` in your terminal.
2. The bot will automatically spin up a local web server and launch your default browser to `http://127.0.0.1:3000`.
3. Use the **Folder Explorer** panel on the left to select a folder inside the one you chose (see below), and click **Analyze Folder** to see detailed visual statistics.

#### Web page: folder and phone

The page reads one folder and the folders inside it, nothing else. Choose it in PowerShell, from the project folder:

```powershell
$env:UAP_GUI_FOLDER = "D:\path\to\UAP File Dumps"
npm run gui
```

That lasts until you close the window. To make `gui.bat` use the folder too, save it once, then open `gui.bat` again:

```powershell
[Environment]::SetEnvironmentVariable('UAP_GUI_FOLDER', 'D:\path\to\UAP File Dumps', 'User')
```

With no folder chosen, the page reads only the folder it is started from. Snapshots that you saved from other folders are hidden, not deleted: choose a folder that holds them to see them again.

Links that lead out of the folder are refused. **Hard links** cannot be told apart from ordinary files, so a hard link in the folder is read even if the same file also has a name somewhere else.

`npm run gui` and `gui.bat` answer on this PC only (`127.0.0.1`). To use the page on your phone, on the same Wi-Fi, save the folder once as above and double-click **`gui-phone.bat`**. Its window shows the address for the phone and a new password for that run. Sign in with any user name, and close the window to stop. If you have set `UAP_GUI_PASSWORD` yourself, it uses that one and does not show it.

Or start it from PowerShell with a password of your own:

1. Choose the folder as above.
2. Set a password of at least 8 characters, letters and digits only, that you use nowhere else. PowerShell 7 hides it while you type, and it is gone when you close the window:

   ```powershell
   $env:UAP_GUI_PASSWORD = Read-Host 'Password for the phone' -MaskInput
   ```

3. Start phone mode. It does not start without a password and a folder:

   ```powershell
   npm run gui:phone
   ```

4. If Windows Firewall asks about Node.js, allow **private** networks only. If the phone cannot connect, check that Windows lists your home Wi-Fi as a private network.
5. On the phone, open the `http://...:3000` address printed after "On your phone". If there are several, try the one that starts with `192.168.` or `10.`.
6. Sign in with any user name and that password.
7. Press `Ctrl+C` in PowerShell to stop.

After 5 wrong passwords in a row, the page refuses that device for 1 minute, even with the right password. Other devices are not affected.

> **Not encrypted:** phone mode uses plain `http`. Anyone who can watch your Wi-Fi traffic can read the password and the reports. Use it at home only, never on public or shared Wi-Fi, and never open the port on your router.

| Setting | Default | Effect |
| --- | --- | --- |
| `UAP_GUI_FOLDER` | the folder it is started from | The one folder the page may read. Needed for phone mode |
| `UAP_GUI_PASSWORD` | none | Password for phone mode. `gui-phone.bat` makes one if it is not set. Not used by `npm run gui` |
| `PORT` | `3000` | Port of the page |

#### Web page: files kept in Google Drive

The PC reads the files and the phone only shows the page, so nothing has to be stored on the phone. The page can read a Google Drive folder once [Google Drive for desktop](https://support.google.com/drive/answer/10838124) makes it a folder on the PC.

1. Install Drive for desktop on the PC and sign in. Find the folder in File Explorer, under **My Drive**.
2. Choose how Drive keeps the files ([Google's comparison](https://support.google.com/drive/answer/13401938)):

   | Mode | What it means for the page |
   | --- | --- |
   | **Stream** (Google's default) | Takes little disk space. Each file is downloaded when the page reads it, so it needs internet, and Drive for desktop must be running |
   | **Mirror** | A full copy of My Drive on the PC. Works offline and suits big folders, but takes the disk space |

   With Stream, you can also right-click the folder in File Explorer and make it available offline before a long analysis.

3. Choose that folder, with the path that File Explorer shows. The drive letter may differ:

   ```powershell
   $env:UAP_GUI_FOLDER = "G:\My Drive\UAP reports"
   Get-ChildItem $env:UAP_GUI_FOLDER   # should list your files
   npm run gui:phone                   # set the password first, as above
   ```

4. To add a file that is on the phone, upload it to that folder in the Google Drive app. Wait until it shows in File Explorer on the PC, then tap **Folders**, **refresh** and **Analyze Folder** on the page.

What to know first:

- **Choose a small folder, not all of My Drive.** Analyze Folder reads every supported file in it and in the folders inside it, and Stream downloads each one.
- **Google Docs, Sheets and Slides are skipped.** On the PC they are only links that open in the browser. Download them as PDF or text into the folder first.
- **Drive shortcuts are skipped.** On Windows they are `.lnk` files. Choose the real folder instead.
- **English copies land in Drive.** For a file that is not in English, the bot writes `<name>.en.txt` next to it, and Drive uploads it. It never replaces a file of that name that it did not make, or its own copy once you have edited it. Copies from older versions carry no mark, so they are left alone too: delete one to get a new copy.
- **The rest stays on the PC.** The cache and saved snapshots are written to the project folder, so they reach Drive only if the project folder is in Drive too.

> **Not tested yet:** this follows Google's help pages and the bot's code. No Drive folder on Windows has been tried with it.

### Option 2: 1-Click Drag-and-Drop Runner

- **Drag-and-Drop**: Simply drag the folder you want to analyze and drop it directly onto the **`run.bat`** file in Windows Explorer.
- **Double-click**: Double-click **`run.bat`** and paste the folder path when prompted.

### Option 3: Command Line Interface (CLI)

The CLI requires a target directory to scan. You pass this path as an argument after the `--` flag.

```powershell
# Syntax
npm start -- "C:\Absolute\Path\To\Your\Source\Folder"

# Example
npm start -- "C:\Users\Public\Documents\Project_Perseus_Lore"
```

If you do not provide a path, the bot will default to scanning its own current working directory (which is usually not what you want for data analysis).

### Understanding the Output

Upon a successful run, the bot outputs a highly structured JSON report directly to your terminal (`stdout`). The report is divided into four analytical tiers:

1. **Descriptive:** Extracts term frequencies, standardizes glossaries, and isolates hard dates/locations.
2. **Diagnostic:** Maps correlation matrices (e.g., specific word usage rates tied to specific dates or locations).
3. **Predictive:** Forecasts keyword and location trends based on the chronological timeline of file modifications.
4. **Prescriptive:** Flags files missing crucial metadata (dates/locations) and recommends folder restructuring for better topic clustering.

*Tip: To save the JSON output to a file instead of reading it in the terminal, you can pipe the output in PowerShell:*
```powershell
npm start -- "C:\Path\To\Folder" > analytics_report.json
```

## Supported File Types

Currently, the ingestion engine natively parses the following extensions:
* `.txt`
* `.md`
* `.json`
* `.csv`
* `.log`
* `.pdf`
* `.png`
* `.jpg`
* `.jpeg`

## Testing & Validation

If you are modifying the codebase or want to verify the pipeline's integrity on your machine, you can run the built-in test suite:

```powershell
npm test
```

If you modify the core architecture or supported commands, regenerate the automated `README.md` documentation by running:

```powershell
npm run docs:generate
```
