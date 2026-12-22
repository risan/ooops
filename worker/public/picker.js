"use strict";

let pickerId = 0;

function projectPicker(projects, selected, onChange) {
  const options = [["all", "All projects"], ...projects.map(({ id, name }) => [String(id), name])];

  return picker("Project", options, selected, onChange, "folder", true);
}

function picker(label, options, selected, onChange, symbol, searchable = false) {
  const id = `options-${++pickerId}`;
  const caption = h("span", { className: "picker-label" });
  const trigger = h("button", { type: "button", className: "picker-trigger", ariaHasPopup: "listbox" },
    icon(symbol), caption, icon("down"));
  const list = h("div", { id, role: "listbox", ariaLabel: label, className: "picker-options" });
  const search = searchable ? h("input", {
    type: "text", placeholder: "Search projects…", ariaLabel: "Search projects", autocomplete: "off",
  }) : null;
  const control = search || trigger;
  control.setAttribute("role", "combobox");
  control.setAttribute("aria-controls", id);
  control.setAttribute("aria-expanded", "false");

  if (search) {
    search.setAttribute("aria-autocomplete", "list");
    search.addEventListener("input", render);
  }

  const menu = h("div", { className: "picker-menu", hidden: true },
    search && h("div", { className: "picker-search" }, icon("search"), search), list);
  const clear = searchable ? h("button", {
    type: "button", className: "picker-clear", ariaLabel: "Clear project selection", title: "All projects",
    onclick: () => choose("all"),
  }, icon("close")) : null;
  const root = h("div", { className: searchable ? "picker project-picker" : "picker" }, trigger, clear, menu);
  let active = -1;
  let matches = [];

  function update(value) {
    selected = value;
    const name = options.find(([key]) => key === value)[1];
    caption.textContent = name;
    trigger.title = name;
    trigger.setAttribute("aria-label", `${label}, ${name}`);

    if (clear) {
      clear.hidden = value === "all";
    }
  }

  function highlight(index) {
    list.children[active]?.classList.remove("highlight");
    active = index;
    const item = list.children[index];

    if (item) {
      item.classList.add("highlight");
      control.setAttribute("aria-activedescendant", item.id);
      item.scrollIntoView({ block: "nearest" });
    } else {
      control.removeAttribute("aria-activedescendant");
    }
  }

  function render() {
    const query = search?.value.trim().toLowerCase() || "";
    matches = options.filter(([, text]) => text.toLowerCase().includes(query));
    list.replaceChildren(...matches.map(([value, text], index) => {
      const option = h("div", {
        id: `${id}-${index}`, role: "option", ariaSelected: String(selected === value),
        onpointermove: () => highlight(index), onclick: () => choose(value),
      }, h("span", {}, text), value === selected && icon("check"));

      return option;
    }));

    if (!matches.length) {
      list.append(h("div", { role: "status", className: "picker-empty" }, "No projects found"));
      highlight(-1);

      return;
    }

    highlight(Math.max(0, matches.findIndex(([key]) => key === selected)));
  }

  function open() {
    menu.hidden = false;
    trigger.setAttribute("aria-expanded", "true");
    control.setAttribute("aria-expanded", "true");

    if (search) {
      search.value = "";
      search.focus();
    }

    render();
    document.addEventListener("pointerdown", outside, true);
  }

  function outside(event) {
    if (!root.contains(event.target)) {
      close();
    }
  }

  function close() {
    document.removeEventListener("pointerdown", outside, true);
    menu.hidden = true;
    trigger.setAttribute("aria-expanded", "false");
    control.setAttribute("aria-expanded", "false");
    control.removeAttribute("aria-activedescendant");
  }

  function choose(value) {
    close();
    update(value);
    trigger.focus();
    onChange(value);
  }

  trigger.addEventListener("click", () => {
    if (menu.hidden) {
      open();
    } else {
      close();
    }
  });
  list.addEventListener("mousedown", (event) => event.preventDefault());
  root.addEventListener("focusout", (event) => {
    if (!root.contains(event.relatedTarget)) {
      close();
    }
  });
  root.addEventListener("keydown", (event) => {
    const key = event.key;

    if (event.target === clear || event.isComposing) {
      return;
    }

    if (key === "ArrowDown" || key === "ArrowUp") {
      event.preventDefault();

      if (menu.hidden) {
        open();
      } else if (matches.length) {
        highlight((active + (key === "ArrowDown" ? 1 : -1) + matches.length) % matches.length);
      }
    } else if (!menu.hidden && (key === "Enter" || (!search && key === " "))) {
      event.preventDefault();

      if (matches[active]) {
        choose(matches[active][0]);
      }
    } else if (!menu.hidden && key === "Escape") {
      event.preventDefault();
      close();
      trigger.focus();
    } else if (key === "Tab") {
      close();
    }
  });
  update(selected);

  return { root, update };
}
