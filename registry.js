// The homepage is built from this file.
// To publish a new tool: make a folder for it, then add one entry to ENTRIES.

window.SITE = {
  title: "Tools",
  tagline: "Small web tools. Everything runs in your browser, with no accounts and no server.",
  noun: "tool",
  nounPlural: "tools",
  source: "https://github.com/reversetuna/tools"
};

// One entry per tool. Fields:
//   name         Short capitalized name, for example "QR Maker"
//   path         Folder name with a trailing slash, for example "qr-maker/"
//   description  One plain sentence saying what it does
//   category     Optional section name on the homepage, for example "Images"
window.ENTRIES = [
  {
    name: "GIF Optimizer",
    path: "gif-optimizer/",
    description: "Shrink a GIF, or turn a GIF, MP4, or MOV into a smaller GIF and a WebM video, with trimming.",
    category: "Images"
  },
  {
    name: "CAD Viewer",
    path: "cad-viewer/",
    description: "Open a FreeCAD, STEP, IGES, STL, OBJ, or 3MF part to cut it, measure it, check wall thickness and mold draft, or see what changed between two versions.",
    category: "CAD"
  }
];
