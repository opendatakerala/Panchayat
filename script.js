'use strict';

// ---------------------------------------------------------------------------
// Endpoints and queries
// ---------------------------------------------------------------------------

const ODK_ENDPOINT = 'https://opendatakerala.wikibase.cloud/query/sparql';
const WIKIDATA_ENDPOINT = 'https://query.wikidata.org/sparql';

// Local bodies, codes and ward counts from OpenDataKerala.
// (Population and LGD code come from Wikidata in a separate request: a
// federated SERVICE call made this query time out.)
const ODK_QUERY = `
PREFIX wd:  <https://opendatakerala.wikibase.cloud/entity/>
PREFIX wdt: <https://opendatakerala.wikibase.cloud/prop/direct/>
PREFIX p:   <https://opendatakerala.wikibase.cloud/prop/>
PREFIX ps:  <https://opendatakerala.wikibase.cloud/prop/statement/>
PREFIX pq:  <https://opendatakerala.wikibase.cloud/prop/qualifier/>
PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
PREFIX wikibase: <http://wikiba.se/ontology#>
PREFIX bd: <http://www.bigdata.com/rdf#>

SELECT ?item ?ilen ?ilml ?district ?districtLabel ?SEC_Kerala_code ?LSG_localbody_code
  # 2015: point in time = 2015, or end time = 2025
  (COALESCE(SAMPLE(?no2015_pt), SAMPLE(?no2015_end)) AS ?no_of_wards_2015)
  # 2025: start time = 2025, else fall back to the 2015 value
  (COALESCE(SAMPLE(?no2025_start), SAMPLE(?no2015_pt), SAMPLE(?no2015_end)) AS ?no_of_wards_2025)
WHERE {
  ?item wdt:P2 ?type .
  VALUES ?type { wd:Q969 wd:Q24 wd:Q967 wd:Q968 wd:Q1064 }

  OPTIONAL { ?item rdfs:label ?ilml . FILTER(LANG(?ilml) = "ml") }
  OPTIONAL { ?item rdfs:label ?ilen . FILTER(LANG(?ilen) = "en") }
  OPTIONAL { ?item wdt:P5  ?district . }
  OPTIONAL { ?item wdt:P21 ?SEC_Kerala_code . }
  OPTIONAL { ?item wdt:P20 ?LSG_localbody_code . }

  OPTIONAL {
    {
      ?item p:P19 ?stmt2015_pt .
      ?stmt2015_pt ps:P19 ?no2015_pt ; pq:P27 ?pt2015 .
      FILTER(YEAR(?pt2015) = 2015)
    }
    UNION
    {
      ?item p:P19 ?stmt2015_end .
      ?stmt2015_end ps:P19 ?no2015_end ; pq:P29 ?end2025 .
      FILTER(YEAR(?end2025) = 2025)
    }
  }
  OPTIONAL {
    ?item p:P19 ?stmt2025_start .
    ?stmt2025_start ps:P19 ?no2025_start ; pq:P28 ?start2025 .
    FILTER(YEAR(?start2025) = 2025)
  }

  SERVICE wikibase:label { bd:serviceParam wikibase:language "en". }
}
GROUP BY ?item ?ilen ?ilml ?district ?districtLabel ?SEC_Kerala_code ?LSG_localbody_code
`;

// Population and LGD code from Wikidata, keyed by Kerala LSG code (P8573).
const WIKIDATA_QUERY = `
SELECT ?lsg ?population ?male ?female ?lgd WHERE {
  ?item wdt:P8573 ?lsg .
  OPTIONAL { ?item wdt:P1082 ?population . }
  OPTIONAL { ?item wdt:P1540 ?male . }
  OPTIONAL { ?item wdt:P1539 ?female . }
  OPTIONAL { ?item wdt:P6425 ?lgd . }
}
`;

const UI_TEXT = {
  ml: { selectPanchayat: 'പഞ്ചായത്ത് തിരഞ്ഞെടുക്കുക', district: 'ജില്ല', loadError: 'ഡാറ്റ ലഭ്യമാക്കാനായില്ല. പേജ് വീണ്ടും ലോഡ് ചെയ്യുക.', unknown: 'അജ്ഞാതം' },
  en: { selectPanchayat: 'Select Panchayat', district: 'District', loadError: 'Error loading data. Please refresh the page.', unknown: 'Unknown' }
};

const NA = 'N/A';

// ---------------------------------------------------------------------------
// State and DOM
// ---------------------------------------------------------------------------

let lsgData = [];
let selectedYear = '2025';

const languageSelect = document.getElementById('language-select');
const locationSelect = document.getElementById('location-select');
const panchayatSelect = document.getElementById('panchayat-select');
const panchayatTable = document.getElementById('panchayat-table');
const populationTable = document.getElementById('population-table');
const panchayatData = document.getElementById('panchayat-data');
const populationData = document.getElementById('population-data');
const loadingAnimation = document.getElementById('loading-animation');
const selectedPanchayat = document.getElementById('selected-panchayat');
const selectedLocation = document.getElementById('selected-location');
const wardsCountElement = document.getElementById('wards-count');
const sidenav = document.getElementById('mySidenav');
const yearRadios = document.querySelectorAll('input[name="year"]');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function currentLang() {
  return languageSelect.value === 'en' ? 'en' : 'ml';
}

function t(key) {
  return UI_TEXT[currentLang()][key];
}

function labelOf(item) {
  const ml = item.ilml && item.ilml.value;
  const en = item.ilen && item.ilen.value;
  return (currentLang() === 'ml' ? ml || en : en || ml) || t('unknown');
}

function valueOf(binding, key) {
  return binding && binding[key] ? binding[key].value : '';
}

function formatNumber(value) {
  if (!value) return NA;
  const n = Number(value);
  return Number.isFinite(n) ? n.toLocaleString('en-IN') : value;
}

// Replace a <tbody>'s content with one row of cells (text only, never HTML).
function fillRow(tbody, values) {
  const row = document.createElement('tr');
  values.forEach(value => {
    const cell = document.createElement('td');
    cell.className = 'has-text-centered';
    cell.textContent = value || NA;
    row.appendChild(cell);
  });
  tbody.replaceChildren(row);
}

function clearDisplays() {
  selectedPanchayat.textContent = '';
  wardsCountElement.textContent = '';
  panchayatData.replaceChildren();
  populationData.replaceChildren();
  panchayatTable.style.display = 'none';
  populationTable.style.display = 'none';
  sidenav.style.display = 'none';
}

async function runQuery(endpoint, query, usePost) {
  const options = { headers: { Accept: 'application/sparql-results+json' } };
  let url = endpoint;
  if (usePost) {
    options.method = 'POST';
    options.headers['Content-Type'] = 'application/x-www-form-urlencoded';
    options.body = 'query=' + encodeURIComponent(query);
  } else {
    url += '?query=' + encodeURIComponent(query);
  }
  const response = await fetch(url, options);
  if (!response.ok) {
    throw new Error(`${endpoint} returned HTTP ${response.status}`);
  }
  const data = await response.json();
  return data.results.bindings;
}

// ---------------------------------------------------------------------------
// Language
// ---------------------------------------------------------------------------

function switchLanguage() {
  const lang = currentLang();
  document.documentElement.lang = lang;

  document.querySelectorAll('[data-en][data-ml]').forEach(el => {
    el.textContent = el.getAttribute('data-' + lang);
  });

  // Re-render dynamic text, keeping the current selection.
  const selected = panchayatSelect.value;
  populatePanchayatList();
  if (selected) {
    panchayatSelect.value = selected;
    displaySelectedPanchayat();
  }
}

// ---------------------------------------------------------------------------
// 1. Fetch all data on load
// ---------------------------------------------------------------------------

async function fetchAllLSGData() {
  loadingAnimation.style.display = 'flex';
  locationSelect.disabled = true;

  const [odkResult, wdResult] = await Promise.allSettled([
    runQuery(ODK_ENDPOINT, ODK_QUERY, true),
    runQuery(WIKIDATA_ENDPOINT, WIKIDATA_QUERY, false)
  ]);

  loadingAnimation.style.display = 'none';

  if (odkResult.status !== 'fulfilled') {
    console.error('Error fetching OpenDataKerala data:', odkResult.reason);
    selectedPanchayat.textContent = t('loadError');
    return;
  }

  // Index Wikidata rows by LSG code. Some items have several rows (multiple
  // population values); keep the first value found for each field.
  const wikidataByLsg = new Map();
  if (wdResult.status === 'fulfilled') {
    wdResult.value.forEach(row => {
      const code = valueOf(row, 'lsg');
      const entry = wikidataByLsg.get(code) || {};
      ['population', 'male', 'female', 'lgd'].forEach(key => {
        if (!entry[key] && valueOf(row, key)) entry[key] = valueOf(row, key);
      });
      wikidataByLsg.set(code, entry);
    });
  } else {
    // Population and LGD code will show as N/A; the rest still works.
    console.error('Error fetching Wikidata data:', wdResult.reason);
  }

  lsgData = odkResult.value.map(item => {
    item.wikidata = wikidataByLsg.get(valueOf(item, 'LSG_localbody_code')) || {};
    return item;
  });

  locationSelect.disabled = false;
  populatePanchayatList();
}

// ---------------------------------------------------------------------------
// 2. Panchayat dropdown for the selected district
// ---------------------------------------------------------------------------

function populatePanchayatList() {
  const selectedOption = locationSelect.options[locationSelect.selectedIndex];
  const districtNameEn = selectedOption ? selectedOption.getAttribute('data-en') : '';

  if (!locationSelect.value || !lsgData.length) {
    panchayatSelect.replaceChildren(new Option('-----', ''));
    panchayatSelect.disabled = true;
    selectedLocation.textContent = '';
    clearDisplays();
    return;
  }

  selectedLocation.textContent = `${selectedOption.text} ${t('district')}`;

  const filtered = lsgData
    .filter(item => valueOf(item, 'districtLabel') === districtNameEn)
    .map(item => ({ uri: item.item.value, label: labelOf(item) }))
    .sort((a, b) => a.label.localeCompare(b.label, currentLang()));

  const options = [new Option(t('selectPanchayat'), '')];
  filtered.forEach(({ uri, label }) => options.push(new Option(label, uri)));
  panchayatSelect.replaceChildren(...options);
  panchayatSelect.disabled = false;
  clearDisplays();
}

// ---------------------------------------------------------------------------
// 3. Show the selected panchayat
// ---------------------------------------------------------------------------

function displaySelectedPanchayat() {
  const uri = panchayatSelect.value;
  const item = uri && lsgData.find(d => d.item.value === uri);
  if (!item) {
    clearDisplays();
    return;
  }

  selectedPanchayat.textContent = labelOf(item);

  const wards = selectedYear === '2015'
    ? valueOf(item, 'no_of_wards_2015')
    : valueOf(item, 'no_of_wards_2025');
  wardsCountElement.textContent = wards || NA;

  fillRow(panchayatData, [
    item.wikidata.lgd,
    valueOf(item, 'LSG_localbody_code'),
    valueOf(item, 'SEC_Kerala_code')
  ]);
  panchayatTable.style.display = '';

  fillRow(populationData, [
    formatNumber(item.wikidata.population),
    formatNumber(item.wikidata.male),
    formatNumber(item.wikidata.female)
  ]);
  populationTable.style.display = '';

  sidenav.style.display = 'block';
}

// ---------------------------------------------------------------------------
// Init (script is loaded at the end of <body>, so the DOM is ready)
// ---------------------------------------------------------------------------

languageSelect.addEventListener('change', switchLanguage);
locationSelect.addEventListener('change', populatePanchayatList);
panchayatSelect.addEventListener('change', displaySelectedPanchayat);
yearRadios.forEach(radio => {
  radio.addEventListener('change', e => {
    selectedYear = e.target.value;
    displaySelectedPanchayat();
  });
});

panchayatSelect.disabled = true;
clearDisplays();
switchLanguage();
fetchAllLSGData();
