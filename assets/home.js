// Renders the homepage from SITE and ENTRIES, which are defined in registry.js.
(function () {
  var site = window.SITE;
  var entries = window.ENTRIES || [];

  document.title = site.title;
  document.getElementById("title").textContent = site.title;
  document.getElementById("tagline").textContent = site.tagline;
  document.getElementById("source").href = site.source;

  var nav = document.getElementById("nav");
  site.links.forEach(function (link) {
    var a = document.createElement("a");
    a.href = link.url;
    a.textContent = link.name;
    if (link.name === site.title) a.className = "here";
    nav.appendChild(a);
  });

  var search = document.getElementById("search");
  var list = document.getElementById("list");
  search.placeholder = "Search " + entries.length + " " + (entries.length === 1 ? site.noun : site.nounPlural);
  if (entries.length === 0) search.hidden = true;

  function matches(entry, words) {
    var text = (entry.name + " " + entry.description + " " + (entry.category || "")).toLowerCase();
    return words.every(function (word) { return text.indexOf(word) !== -1; });
  }

  function render() {
    var words = search.value.toLowerCase().split(/\s+/).filter(Boolean);
    var shown = entries.filter(function (entry) { return matches(entry, words); });
    list.textContent = "";

    if (shown.length === 0) {
      var p = document.createElement("p");
      p.className = "empty";
      p.textContent = entries.length === 0
        ? "No " + site.nounPlural + " yet."
        : "No " + site.nounPlural + " match that search.";
      list.appendChild(p);
      return;
    }

    // Group by category, keeping the order in which categories first appear.
    var names = [];
    var groups = {};
    shown.forEach(function (entry) {
      var name = entry.category || "";
      if (!groups[name]) { groups[name] = []; names.push(name); }
      groups[name].push(entry);
    });

    names.forEach(function (name) {
      var section = document.createElement("section");
      section.className = "group";
      if (name) {
        var h2 = document.createElement("h2");
        h2.textContent = name;
        section.appendChild(h2);
      }
      var grid = document.createElement("div");
      grid.className = "grid";
      groups[name].forEach(function (entry) {
        var a = document.createElement("a");
        a.className = "cell";
        a.href = entry.path;
        var h3 = document.createElement("h3");
        h3.textContent = entry.name;
        var p = document.createElement("p");
        p.textContent = entry.description;
        a.appendChild(h3);
        a.appendChild(p);
        grid.appendChild(a);
      });
      section.appendChild(grid);
      list.appendChild(section);
    });
  }

  search.addEventListener("input", render);
  document.addEventListener("keydown", function (event) {
    if (event.key === "/" && document.activeElement !== search) {
      event.preventDefault();
      search.focus();
    }
  });
  render();
})();
