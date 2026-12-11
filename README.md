# Camper Maps

Hartă personală pentru călătorii cu autorulota, microcamperul, mașina cu cort pe plafon sau cortul, în România și Republica Moldova. Aplicație web instalabilă pe telefon (PWA), fără chei API plătite.

## Ce face

- **Puncte de interes din OpenStreetMap:** apă potabilă, deversare casetă WC / ape gri, benzinării, GPL, parcări gratuite, aree pentru autorulote, campinguri, dușuri, toalete, încărcare electrică, magazine, spălătorii, service/vulcanizări, cabane/refugii, belvedere. Filtre pe categorii și pe rază (5–100 km).
- **Detalii la fiecare punct:** program, taxă, ce oferă (apă, ape gri, curent), poze din Wikimedia Commons / Wikidata / OSM, link la Google Maps pentru recenzii, vremea cu alertă de rafale pentru cortul de plafon, răsărit/apus.
- **Navigație** (Valhalla, server public FOSSGIS) cu indicații vocale în română, opriri multiple, rute alternative, evitare taxe/autostrăzi/drumuri nepavate și **profil de gabarit** (înălțime, lățime, lungime, masă). Peste 3,5 t folosește profilul de camion.
- **Strat de restricții de gabarit:** arată pe hartă podurile/drumurile pe unde nu încape vehiculul tău.
- **Vitezometru GPS** cu limita legală (din OSM sau estimată după tipul drumului, RO/MD, inclusiv limitele pentru > 3,5 t) și avertizare sonoră la depășire.
- **Trasee turistice marcate** (Waymarked Trails), detalii traseu, navigație pe jos până la cel mai apropiat punct al traseului.
- Căutare (Nominatim), favorite, „apă / deversare / benzină de-a lungul traseului”.

## Rulare locală

E un site static, fără build:

```sh
python3 -m http.server 8000
# deschide http://localhost:8000
```

GPS-ul funcționează doar pe `https://` sau `localhost`.

## Publicare privată (Cloudflare Pages + Access)

1. Cloudflare → Workers & Pages → Create → Pages → Connect to Git → acest repository. Build command: gol. Output directory: `/`.
2. Zero Trust → Access → Applications → Add → Self-hosted, domeniul `*.pages.dev` al proiectului (și `<proiect>.pages.dev`), Policy: Allow, Include → Emails → adresa ta. Login cu cod pe email (One-time PIN).

## Surse de date

© OpenStreetMap contributors (ODbL), Overpass API, Valhalla / FOSSGIS, OpenTopoMap, Esri World Imagery, Waymarked Trails, Open-Meteo, Wikimedia Commons, Nominatim.
