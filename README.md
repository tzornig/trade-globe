# Trade Globe

An interactive 3D globe of world trade in goods, 1995–2024.

**Live:** https://tzornig.github.io/trade-globe/

Pick a country, by clicking it or searching for it, to see:

- its total exports or imports, world rank and world share, year by year
- its top 8 trading partners, drawn as arcs on the globe, each with the partner's own ranking of it
- its biggest product categories (HS2 chapters)
- what it stands out for selling or buying: the products with the highest revealed comparative advantage (HS4 level)
- how concentrated its trade is in its top 3 partners

A slider moves through all 30 years. Arc thickness can show each partner's share of that country's trade, or the dollar value on one scale shared by every country, so a giant economy and a small one can be compared directly.

## How it's built

- **`pipeline/build.mjs`**: a Node script that streams the raw BACI CSVs (about 8GB, one row per exporter × importer × HS6 product × year) and reduces them to a small summary per country and year.
- **`pipeline/hs2_labels.csv`** and **`pipeline/hs4_names.csv`**: hand-written plain names for the product categories.
- **`build/`**: the pipeline's output, committed so the site needs no build step to run.
- **`web/index.html`**: the whole front end, built on [globe.gl](https://github.com/vasturiano/globe.gl) and [Natural Earth](https://www.naturalearthdata.com/) country shapes.

To run it locally, open `web/index.html` in a browser. No server needed.

To rebuild the data, download a BACI release from CEPII into `data/raw/` (for example `data/raw/HS92/`) and run `node pipeline/build.mjs`.

## Data

Trade data: [CEPII BACI](https://www.cepii.fr/CEPII/en/bdd_modele/bdd_modele_item.asp?id=37), HS92 revision, released under the Etalab Open Licence 2.0.
Gaulier, G. and Zignago, S. (2010). *BACI: International Trade Database at the Product-Level. The 1994-2007 Version.* CEPII Working Paper 2010-23.

Some caveats are shown in the app itself:

- The most recent year is provisional; CEPII revises it in the next release.
- Taiwan's trade comes from BACI code 490 ("Other Asia, nes"), which is built from what its partners report.
- BACI drops Hong Kong's re-exports, so its totals here are far below its own official figures.
