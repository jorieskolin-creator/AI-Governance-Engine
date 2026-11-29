const printButton = document.getElementById("print-guide-button");
if (printButton) {
  printButton.addEventListener("click", () => window.print());
}

const links = Array.from(document.querySelectorAll(".toc a"));
const sections = links.map((link) => {
  const href = link.getAttribute("href");
  return href && href.startsWith("#") ? document.querySelector(href) : null;
});

function updateActiveLink() {
  if (!links.length) return;
  let currentIndex = 0;
  const scrollPosition = window.scrollY + 140;
  sections.forEach((section, index) => {
    if (section && section.offsetTop <= scrollPosition) {
      currentIndex = index;
    }
  });
  links.forEach((link, index) => {
    link.classList.toggle("active", index === currentIndex);
  });
}

window.addEventListener("scroll", updateActiveLink, { passive: true });
updateActiveLink();
