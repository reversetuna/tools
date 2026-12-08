// The homepage is built from this file.
// To publish a new tool: make a folder for it, then add one entry to ENTRIES.

window.SITE = {
  title: "Tools",
  tagline: "Small web tools. Everything runs in your browser, with no accounts and no server.",
  noun: "tool",
  nounPlural: "tools",
  source: "https://github.com/reversetuna/tools",
  links: [
    { name: "Tools", url: "https://tools.reversetuna.com/" },
    { name: "Experiments", url: "https://exp.reversetuna.com/" }
  ]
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
  }
];
