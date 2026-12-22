for (const code of document.querySelectorAll(".setup pre code, .pair pre code")) {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = "Copy";
  button.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(code.textContent);
      button.textContent = "Copied";
    } catch {
      button.textContent = "Select it";
    }

    setTimeout(() => {
      button.textContent = "Copy";
    }, 1500);
  });
  code.after(button);

  // Code that scrolls sideways has to be reachable with the keyboard.
  if (code.scrollWidth > code.clientWidth) {
    code.tabIndex = 0;
  }
}
