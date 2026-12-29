// Nur für die Rezeptseite. Bauen: siehe CLAUDE.md
module.exports = {
  content: ["./butter-chicken.html"],
  theme: {
    extend: {
      fontFamily: {
        sans: ["Inter", "sans-serif"],
        serif: ['"Playfair Display"', "serif"],
      },
      colors: {
        cream: "#FAF6F0",
        card: "#FFFFFF",
        saffron: "#D97706",
        terracotta: "#C2410C",
        spice: "#9A3412",
        charcoal: "#292524",
        muted: "#78716C",
      },
    },
  },
};
