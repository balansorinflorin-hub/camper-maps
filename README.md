# Camper Maps

Hartă personală pentru călătorii cu autorulota, microcamperul, mașina cu cort pe plafon sau cortul, în România și Republica Moldova. Aplicație web instalabilă pe telefon (PWA), fără chei API plătite.

## Ce face

- **Puncte de interes din OpenStreetMap:** apă potabilă, deversare casetă WC / ape gri, benzinării, GPL, parcări gratuite, aree pentru autorulote, campinguri, dușuri, toalete, încărcare electrică, magazine, spălătorii, service/vulcanizări, cabane/refugii, belvedere. Filtre pe categorii și pe rază (5–100 km).
- **Detalii la fiecare punct:** program, taxă, ce oferă (apă, ape gri, curent), poze din Wikimedia Commons / Wikidata / OSM, link la Google Maps pentru recenzii, vremea cu alertă de rafale pentru cortul de plafon, răsărit/apus.
- **Navigație** (Valhalla, server public FOSSGIS) cu indicații vocale în română, opriri multiple, rute alternative, evitare taxe/autostrăzi/drumuri nepavate, **trei variante de traseu** (cel mai rapid, cel mai scurt, cel mai ușor de condus) și **profil de gabarit** (înălțime, lățime, lungime, masă). Peste 3,5 t folosește profilul de camion. **Duratele și ora sosirii** țin cont de viteza maximă a vehiculului (85 km/h implicit), și pe autostradă.
- **Puncte și trasee salvate pe telefon:** zonele deja văzute rămân disponibile când serverul e ocupat, cu vechimea datelor afișată.
- **Strat de restricții de gabarit:** arată pe hartă podurile/drumurile pe unde nu încape vehiculul tău.
- **Vitezometru GPS** cu limita legală (din OSM sau estimată după tipul drumului, RO/MD, inclusiv limitele pentru > 3,5 t) și avertizare sonoră la depășire.
- **Trasee turistice marcate** desenate din OpenStreetMap cu marcajul real (`osmc:symbol`: bandă, cruce, triunghi, punct și culoarea) sau colorate după dificultate (`sac_scale` T1–T6). La fiecare porțiune: dificultate, lungime și durată (din OSM sau estimată din lungime + altitudine Open-Meteo, regula DIN 33466). Sub zoom 12: straturile Waymarked Trails.
- **Căutare cu sugestii în timp ce scrii**, din lista de localități, vârfuri, campinguri (OpenStreetMap), castele și muzee (Wikidata) livrată cu aplicația (merge și fără internet); adresele se caută la cerere cu Nominatim. Favorite, „apă / deversare / benzină de-a lungul traseului”.

## Rulare locală

E un site static, fără build:

```sh
python3 -m http.server 8000
# deschide http://localhost:8000
```

GPS-ul funcționează doar pe `https://` sau `localhost`.

## Teste

```sh
node --test tests/*.test.mjs tests/perf/*.test.mjs   # logică, cache, limite de viteză
node tests/smoke.cjs                                 # aplicația în browser (Playwright), cu servicii simulate
```

## Datele livrate cu aplicația

`data/` conține punctele și traseele marcate din OpenStreetMap pentru România, Moldova și marginile lor, ca harta să meargă și când serverele sunt ocupate. După 7 zile (puncte) sau 14 zile (trasee), aplicația le împrospătează singură, pe zona văzută. Actualizare completă, cam 30 de minute: `node tools/snapshot.mjs`, `node tools/places.mjs` (lista de căutare), apoi `python3 tools/bump-version.py`.

## Aplicația Android

Proiectul Capacitor e în `mobile/` și împachetează aceleași fișiere web în APK. Are nevoie de Node 24+, JDK 21 și Android SDK (`ANDROID_HOME`).

```sh
cd mobile && npm install
npm run apk:debug    # APK de test
CAMPER_KEYSTORE=/cale/camper-maps.jks CAMPER_KEYSTORE_PASSWORD=… npm run apk
```

Testul punții native, după `npm run sync`: `node tests/native.cjs`.

Cheia de semnare nu se pune în repository. Fără aceeași cheie, Android refuză actualizarea peste versiunea instalată. La fiecare versiune nouă, crește `versionCode` și `versionName` în `mobile/android/app/build.gradle`.

## Publicare (GitHub Pages)

Repo public → Settings → Pages → Source: Deploy from a branch → `main` / `(root)`. Adresa: https://balansorinflorin-hub.github.io/camper-maps/

## Surse de date

© OpenStreetMap contributors (ODbL), Overpass API, Valhalla / FOSSGIS, OpenTopoMap, Esri World Imagery, Waymarked Trails, Open-Meteo (vreme și altitudine), Wikimedia Commons, Wikidata (CC0), Nominatim.
