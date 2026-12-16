import { CRScraperPreenlistment } from "./utils/crscraper_preenlistment.js";
import { CRScraperRegistration } from "./utils/crscraper_registration.js";
import { isLoggedIn } from "./utils/scraper_helpers.js";
import { exportScrapedDataToCSV } from "./utils/csv_exporter.js";

const workerUrl = chrome.runtime.getURL('./schedule_worker.js');

let scheduleWorker;
try {
  scheduleWorker = new Worker(workerUrl, { type: 'module' });
} catch (err) {
}

function getBlockedTimes() {
  const blocked = [];
  document.querySelectorAll('.grid-cell').forEach(cell => {
    if (cell.dataset.blocked === 'true') {
      blocked.push({
        day: cell.dataset.day,
        slot: Number(cell.dataset.slot),
        // optional human‑readable time:
        time: slotToTime(Number(cell.dataset.slot))
      });
    }
  });
  return blocked;
}

function probAtLeastOne(ps) {
  // ps is an array of 0…1 probabilities
  return 1 - ps.reduce((prod, p) => prod * (1 - p), 1);
}

// TODO: small improvement is to memoize this
function slotToTime(slot) {
  const hour = 7 + Math.floor(slot/2);
  const minute = slot % 2 === 0 ? '00' : '30';
  const ampm = hour < 12 ? 'AM' : 'PM';
  const h12 = ((hour + 11) % 12) + 1;
  return `${h12}:${minute} ${ampm}`;
}

// TODO: small improvement is to memoize this
function timeToSlots(timeStr) {
  let [rawStart, rawEnd] = timeStr.split('-').map(s => s.trim());
  // pull off AM/PM from end
  const mEnd = rawEnd.match(/(AM|PM)$/i);
  if (!mEnd) throw new Error("Cannot parse end time: " + rawEnd);
  const ampm = mEnd[1].toUpperCase();
  let end = rawEnd.replace(/(AM|PM)$/i, '');
  let start = rawStart;

  // if start has no AM/PM, tack on the one from end
  if (!/AM|PM$/i.test(start)) start += ampm;

  // ensure both have minutes
  function normalize(t) {
    // now t looks like “H” or “H:MM” plus AM/PM
    const m = t.match(/^(\d{1,2})(?::(\d{2}))?(AM|PM)$/i);
    if (!m) throw new Error("Bad time: " + t);
    let h = parseInt(m[1],10), mm = m[2] ? parseInt(m[2],10) : 0, ap = m[3].toUpperCase();
    // roll 12‑hour to 24‑hour
    if (h === 12) h = ap === 'AM' ? 0 : 12;
    else if (ap === 'PM') h += 12;
    return { h, mm };
  }

  const s = normalize(start);
  const e = normalize(end + ampm);

  // compute minutes since 7:00
  const toSlot = ({h, mm}) => ((h * 60 + mm) - (7 * 60)) / 30; // Don't floor this to output floating points. This is so that we account for 11:45, 12:45...

  return [ toSlot(s), toSlot(e) ];
}

// assume your existing timeToSlots returns [floatStart, floatEnd]
function timeToSlotsBucketed(timeStr) {
  const [rawStart, rawEnd] = timeToSlots(timeStr);
  // floor the start into its half‑hour bin, ceil the end so you cover
  const startSlot = Math.floor(rawStart);
  const endSlot   = Math.ceil (rawEnd);
  return [startSlot, endSlot];
}

function disableButtons(fetchBtn, clearBtn, switchViewBtn, showSimilarBtn) {
  fetchBtn.disabled = true;
  clearBtn.disable = true;
  switchViewBtn.disabled = true;
  showSimilarBtn.disabled = true;
}

function enableButtons(fetchBtn, clearBtn, switchViewBtn, showSimilarBtn) {
  // Prevent spam by disabling buttons for 1 second before enabling
  setTimeout(() => {
    fetchBtn.disabled = false;
    clearBtn.disabled = false;
    switchViewBtn.disabled = false;
    showSimilarBtn.disabled = false;
  }, 1000);
}

// Global map for day parsing, maybe there's a better way of doing this
// TODO: improve this
const dayMap = {
  "M": ["Monday"],
  "T": ["Tuesday"],
  "W": ["Wednesday"],
  "Th": ["Thursday"],
  "F": ["Friday"],
  "S": ["Saturday"],
  "Su": ["Sunday"],
  // "MWF": ["Monday", "Wednesday", "Friday"],
  // "TTh": ["Tuesday", "Thursday"],
  // "WF": ["Wednesday", "Friday"],
  // "TF": ["Tuesday", "Friday"],
  // "MW": ["Monday", "Wednesday"],
  // "MTWThF": ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"]
};

const tokenPattern = new RegExp(Object.keys(dayMap).sort((a, b) => b.length - a.length).join("|"), 'g');

function parseDays(dayCode) {
  return (dayCode.match(tokenPattern) || []).flatMap(token => dayMap[token]);
}

// For caching -> { urlKey: JSON payload }
const scheduleCache = new Map();

// For collecting similar structure of time slots
let similarShapeCombinations = new Map();

document.addEventListener('DOMContentLoaded', async () => {
  // Add loading animation here
  const loading = document.getElementById('loading-overlay');
  const loadingStatus = document.getElementById('loading-status');
  const loadingResults = document.getElementById('loading-overlay-results');

  // Show loading animation
  loading.classList.remove('hidden'); 

  // While fetching student priority and RUPP data, buttons should be disabled 
  const fetchBtn = document.getElementById('fetchBtn');
  fetchBtn.disabled = true;  // Start disabled
  const clearBtn = document.getElementById('clearPaint');
  clearBtn.disabled = true; // Start disabled
  const switchViewBtn = document.getElementById('toggleView');
  switchViewBtn.disabled = true; // Start disabled
  const showSimilarBtn = document.getElementById('showSimilar');
  showSimilarBtn.disabled = true; // Start disabled

  // This is for the visual or table view button
  let isVisual = false;
  let lastArgs = null;
  document.getElementById('toggleView').addEventListener('click', () => {
    if (!lastArgs) return; // Nothing to show yet
    // Put loading animation here
    results.innerHTML = `
      <div id="loading-overlay-results" class="hidden">
        <div class="spinner"></div>
        <span id="loading-status-results">Loading...</span>
      </div>
    `;
    const loadingResults = document.getElementById('loading-overlay-results');
    const loadingStatus = document.getElementById('loading-status-results');

    disableButtons(fetchBtn, clearBtn, switchViewBtn, showSimilarBtn);

    // Show loading animation
    loadingResults.classList.remove('hidden');

    // Allow DOM to update before rendering table
    // Setting timeout here helps the DOM to show the loading animation first then do the heavy lifting next (rendering table)
    setTimeout(() => {
      isVisual = !isVisual;
      document.getElementById('toggleView').textContent = isVisual ? 'Switch to table view' : 'Switch to visual view';
      // Rerender with the same filters + data
      renderTable(...lastArgs);
      loadingResults.classList.add('hidden');
      enableButtons(fetchBtn, clearBtn, switchViewBtn, showSimilarBtn);
    }, 0);
  });

  // Add a new button here that listens to activate renderSimilarShapeCombination
  document.getElementById('showSimilar').addEventListener('click', () => {
    currentStart = 0;
    results.scrollTop = 0;
    // Put loading animation here
    results.innerHTML = `
      <div id="loading-overlay-results" class="hidden">
        <div class="spinner"></div>
        <span id="loading-status-results">Loading...</span>
      </div>
    `;
    const loadingResults = document.getElementById('loading-overlay-results');
    const loadingStatus = document.getElementById('loading-status-results');

    disableButtons(fetchBtn, clearBtn, switchViewBtn, showSimilarBtn);

    // Show loading animation
    loadingResults.classList.remove('hidden');

    setTimeout(() => {
      // Show the sentinel once, at the very bottom of the content
      sentinel = document.createElement('div');
      sentinel.id = 'load-sentinel';
      results.appendChild(sentinel);

      // Set up the IntersectionObserver
      const options = {
        root: results, // Watch within scrollable `#results`
        rootMargin: '0px',
        threshold: 1 // Sentinel must be fully in view
      };
      observer = new IntersectionObserver(entries => {
        if (entries[0].isIntersecting) { // This acts like a callback
          renderSimilarShapeCombination();
        }
      }, options);

      renderSimilarShapeCombination();
      
      // Observe the sentinel for when it's in view
      observer.observe(sentinel);

      loadingResults.classList.add('hidden');
      enableButtons(fetchBtn, clearBtn, switchViewBtn, showSimilarBtn);
    }, 0);
  });

  // For dynamic rendering of table and infinite scrolling
  const CHUNK_SIZE = 100;
  let currentStart = 0;
  let sentinel; // Declare sentinel for use in infinite scrolling
  let observer; // IntersectionObserver for sentinel

  // Format the table at the sidebar by generating time slots with for loop, hard coding div's is tiring
  const container = document.querySelector('.grid-container');
  for (let slot = 0; slot < 25; slot++) {
    // 1) time label
    const hour = 7 + Math.floor(slot / 2);
    const minute = slot % 2 === 0 ? '00' : '30';
    const ampm = hour < 12 ? 'AM' : 'PM';
    const displayHour = ((hour + 11) % 12) + 1;
    const label = document.createElement('div');
    label.className = 'grid-times';
    label.textContent = `${displayHour}:${minute} ${ampm}`;
    container.appendChild(label);

    // 2) one cell per day Mon–Sat (6)
    for (let day = 0; day < 6; day++) {
      const cell = document.createElement('div');
      cell.className = 'grid-cell';
      cell.dataset.blocked = 'false';
      cell.addEventListener('click', () => {
        cell.dataset.blocked = cell.dataset.blocked === 'true' ? 'false' : 'true';
        cell.classList.toggle('blocked');
      });

      cell.dataset.day = ['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'][day];
      cell.dataset.slot = slot;  

      container.appendChild(cell);
    }
  }

  // -----------------------
  // Time table painting logic
  let isMouseDown = false;
  let paintMode = null; // "block" or "unblock"

  // This is called if dragging mouse click
  function applyPaint(cell) {
    if (paintMode === 'block') {
      cell.dataset.blocked = 'true';
      cell.classList.add('blocked');
    } else if (paintMode === 'unblock') {
      cell.dataset.blocked = 'false';
      cell.classList.remove('blocked');
    }
  }

  // Basically two modes of input:
  // 1) Single‐click toggle
  container.addEventListener('click', e => {
    if (!e.target.classList.contains('grid-cell')) return;
    const cell = e.target;
    const blocked = cell.dataset.blocked === 'true';
    cell.dataset.blocked = (!blocked).toString();
    cell.classList.toggle('blocked', !blocked);
  });

  // 2) Brush‐painting on drag
  container.addEventListener('mousedown', e => {
    if (!e.target.classList.contains('grid-cell')) return;
    isMouseDown = true;
    // decide if we're blocking or unblocking
    paintMode = e.target.dataset.blocked === 'true' ? 'unblock' : 'block';
    applyPaint(e.target);
    e.preventDefault(); // prevents text selection
  });

  container.addEventListener('mouseover', e => {
    if (!isMouseDown) return;
    if (!e.target.classList.contains('grid-cell')) return;
    applyPaint(e.target);
  });

  window.addEventListener('mouseup', () => {
    isMouseDown = false;
    paintMode = null;
  });
  // -----------------------

  // Only fetch priority once!
  const status = document.getElementById('status');
  loadingStatus.textContent = 'Fetching your registration priority...';

  // Get classmessages and scrape priorities HTML page
  let classMsgHtml;
  try {
    const classMsgResp = await fetch('https://crs.upd.edu.ph/user/view/classmessages', {
      credentials: 'include'
    });
    classMsgHtml = await classMsgResp.text();
  } catch (err) {
    console.error('Failed to fetch CRS priority data:', err);
    loadingStatus.textContent = 'Could not connect to CRS. Check your internet connection and refresh the page.';
    return;
  }

  // DOM Parser
  const crscraperPreenlistment = new CRScraperPreenlistment();
  crscraperPreenlistment.getPriority(classMsgHtml);
  const preenlistment_priority = crscraperPreenlistment.preenlistmentPriority;
  const registration_priority = crscraperPreenlistment.registrationPriority;

  if (preenlistment_priority === "" && registration_priority === "") {
    loadingStatus.textContent = 'Session expired. Login into CRS again.';
    throw new Error('Session expired. Login into CRS again.');
  }

  console.log('Preenlistment Priority:', preenlistment_priority);
  console.log('Registration Priority:', registration_priority);

  // Fetches each course URL's HTML and scrapes it into a CRScraper instance.
  // Shared by the "Fetch Courses" preview and the "Generate Schedules" flow.
  // onProgress(text) is called with a human-readable phase description.
  async function scrapeCourseUrls(urls, onProgress) {
    // Get HTML pages for each course URL and scrape each table by calling the backend
    let allSchedules = [];
    let allCourseHTML = [];
    let isPreenlismentLink = false;
    let isRegistrationLink = false;
    let endpointCall = "";
    let crscraper;

    let preenlistmentCount = 0;
    let registrationCount = 0;

    for (let url of urls) {
      // Remove "https://crs.upd.edu.ph/preenlistment/" or "https://crs.upd.edu.ph/student_registration/" from the URL before displaying
      let displayUrl = url.replace("https://crs.upd.edu.ph/preenlistment/", "");
      displayUrl = displayUrl.replace("https://crs.upd.edu.ph/student_registration/", "");
      onProgress(`Processing ${displayUrl}...`);

      if (url.includes('/preenlistment')) preenlistmentCount++;
      if (url.includes('/student_registration')) registrationCount++;

      // Fetch the course page HTML
      const courseResp = await fetch(url, { credentials: 'include' });
      const courseHtml = await courseResp.text();

      // The session may have expired since the popup was opened; CRS then
      // serves the landing/login page instead of the real search results.
      if (!isLoggedIn(courseHtml)) {
        throw new Error('Session expired. Login into CRS again.');
      }

      // Then collect all HTMLs
      allCourseHTML.push(courseHtml);
    }

    // Ensure all URLs are of the same type
    if (preenlistmentCount === urls.length) {
      endpointCall = '/scrape-links-preenlistment';
      crscraper = new CRScraperPreenlistment();
    } else if (registrationCount === urls.length) {
      endpointCall = '/scrape-links-registration';
      crscraper = new CRScraperRegistration();
    } else {
      throw new Error('All URLs must be either preenlistment or registration links.');
    }

    crscraper.preenlistmentPriority = preenlistment_priority;
    crscraper.registrationPriority = registration_priority;
    crscraper.accessAllPossibleCourseSchedules(allCourseHTML);

    return crscraper;
  }

  // ----- Download scraped data as CSV -----
  // Data from whichever of "Fetch Courses" / "Generate Schedules" scraped most recently
  let lastScrapedData = null;
  const downloadCsvBtn = document.getElementById('downloadCsvBtn');
  downloadCsvBtn.addEventListener('click', () => {
    if (!lastScrapedData) return;
    exportScrapedDataToCSV(lastScrapedData);
  });
  // ----- End download scraped data as CSV -----

  // ----- Preferred section(s) filter -----
  // Scraped course data from the "Fetch Courses" step, used to populate the
  // course/section dropdowns below. Empty until a fetch succeeds.
  let fetchedCourseData = [];

  const fetchCoursesBtn = document.getElementById('fetchCoursesBtn');
  const preferredSectionsList = document.getElementById('preferredSectionsList');
  const addPreferredSectionBtn = document.getElementById('addPreferredSectionBtn');

  function getCourseNames() {
    return fetchedCourseData.map(obj => Object.keys(obj)[0]);
  }

  function getSectionsForCourse(courseName) {
    const entry = fetchedCourseData.find(obj => Object.keys(obj)[0] === courseName);
    if (!entry) return [];
    return entry[courseName].map(secObj => {
      const sectionName = Object.keys(secObj)[0];
      const meets = secObj[sectionName];
      const timeLabel = meets.map(m => `${m.Day} ${m.Time}`).join(', ');
      return { name: sectionName, label: `${sectionName} (${timeLabel})` };
    });
  }

  function populateSelect(select, options, placeholder) {
    const current = select.value;
    select.textContent = '';
    const placeholderOpt = document.createElement('option');
    placeholderOpt.value = '';
    placeholderOpt.textContent = placeholder;
    select.appendChild(placeholderOpt);
    options.forEach(opt => {
      const el = document.createElement('option');
      el.value = opt.value;
      el.textContent = opt.label;
      select.appendChild(el);
    });
    if (options.some(opt => opt.value === current)) select.value = current;
  }

  function createPreferredSectionRow() {
    const row = document.createElement('div');
    row.className = 'preferred-section-row';

    const courseSelect = document.createElement('select');
    const sectionSelect = document.createElement('select');

    populateSelect(courseSelect, getCourseNames().map(c => ({ value: c, label: c })), 'Select course');
    populateSelect(sectionSelect, [], 'Select section');

    courseSelect.addEventListener('change', () => {
      populateSelect(
        sectionSelect,
        getSectionsForCourse(courseSelect.value).map(s => ({ value: s.name, label: s.label })),
        'Select section'
      );
    });

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.textContent = '✕';
    removeBtn.addEventListener('click', () => row.remove());

    row.appendChild(courseSelect);
    row.appendChild(sectionSelect);
    row.appendChild(removeBtn);
    return row;
  }

  function refreshPreferredSectionCourseOptions() {
    preferredSectionsList.querySelectorAll('.preferred-section-row').forEach(row => {
      const [courseSelect] = row.querySelectorAll('select');
      populateSelect(courseSelect, getCourseNames().map(c => ({ value: c, label: c })), 'Select course');
    });
  }

  function getPreferredSections() {
    return Array.from(preferredSectionsList.querySelectorAll('.preferred-section-row'))
      .map(row => {
        const [courseSelect, sectionSelect] = row.querySelectorAll('select');
        return { course: courseSelect.value, section: sectionSelect.value };
      })
      .filter(p => p.course && p.section);
  }

  addPreferredSectionBtn.addEventListener('click', () => {
    preferredSectionsList.appendChild(createPreferredSectionRow());
  });

  fetchCoursesBtn.addEventListener('click', async () => {
    const raw = document.getElementById('urls').value.trim();
    if (!raw) {
      status.textContent = 'Please enter at least one URL.';
      return;
    }
    const urls = raw.split(',').map(u => u.trim()).filter(u => u);

    // Only pause the buttons relevant to fetching; leave switchViewBtn/showSimilarBtn
    // alone since they should stay disabled until a schedule has actually been generated.
    fetchBtn.disabled = true;
    fetchCoursesBtn.disabled = true;
    status.textContent = 'Fetching courses...';

    try {
      const crscraper = await scrapeCourseUrls(urls, text => { status.textContent = text; });
      fetchedCourseData = crscraper.data;
      lastScrapedData = crscraper.data;
      downloadCsvBtn.disabled = false;
      refreshPreferredSectionCourseOptions();
      addPreferredSectionBtn.disabled = false;
      status.textContent = `Fetched ${fetchedCourseData.length} course(s). You can now set preferred sections.`;
    } catch (err) {
      console.error(err);
      status.textContent = 'Error: ' + err.message;
    } finally {
      fetchBtn.disabled = false;
      fetchCoursesBtn.disabled = false;
    }
  });
  // ----- End preferred section(s) filter -----

  // Fetch from latest RUPP website.
  // Since Promises resolve to Response in this case, we need to use await to avoid unresolved Promises. 
  // This fixes the 'RUPP1JSON' is not a function.
  // Since we use await, we need to use async in 'DOMContentLoaded
  const teacherMap = new Map();

  try {
    loadingStatus.textContent = 'Fetching RUPP data...'
    const RUPP1Data = await fetch('https://rupp-backend-vblj.onrender.com/api/rupp/teachers');
    const RUPP1JSON = await RUPP1Data.json();
    RUPP1JSON.teachers.forEach(t => {
      const key = `${t.firstName} ${t.lastName}`.toLowerCase();
      teacherMap.set(key, t.id);
    });
  } catch (e) {
    console.error("Could not load RUPP teacher map", e);
  } finally {
    fetchBtn.disabled = false; // Now safe to click
    clearBtn.disabled = false;  
  }

  loadingStatus.textContent = '';

  // Stop loading animation here
  loading.classList.add('hidden'); 

  document.getElementById('clearPaint').addEventListener('click', () => {
    document.querySelectorAll('.grid-cell').forEach(cell => {
      cell.dataset.blocked = 'false';
      cell.classList.remove('blocked');
    });
  });

  // Elapsed-time counter shown while the worker is generating schedules
  let genTimerInterval = null;

  document.getElementById('fetchBtn').addEventListener('click', async () => {
    // Fetch from the timetable
    const forbiddenSlots = getBlockedTimes();
    console.log('User blocked these:', forbiddenSlots);

    // Put this locally instead of globally to catch the input right away.
    // Then we feed this in renderTable.
    const faveProfsInput = document.getElementById('professorName');
    const strictProfMatchCheckbox = document.getElementById('strictProfMatch');

    // I've put this here so that it awaits right away. This is a bug when I try to change the input box last second after clicking the fetchBtn
    const rawProfs = faveProfsInput.value.split(',').map(s => s.trim().toLowerCase()).filter(s => s.length > 0);
    console.log('rawProfs', rawProfs);

    const strict = strictProfMatchCheckbox.checked;
    console.log('strict', strict);

    const status = document.getElementById('status');
    const results = document.getElementById('results');
    const raw = document.getElementById('urls').value.trim();

    if (!raw) {
      status.textContent = 'Please enter at least one URL.';
      return;
    }

    // Put loading animation here
    results.innerHTML = `
      <div id="loading-overlay-results" class="hidden">
        <div class="spinner"></div>
        <span id="loading-status-results">Loading...</span>
      </div>
    `;
    const loadingResults = document.getElementById('loading-overlay-results');
    const loadingStatus = document.getElementById('loading-status-results');

    // Show loading animation
    loadingResults.classList.remove('hidden');

    // Disable all buttons
    disableButtons(fetchBtn, clearBtn, switchViewBtn, showSimilarBtn);

    status.textContent = '';

    const urls = raw.split(',').map(u=>u.trim()).filter(u=>u);
    const urlKey = urls.slice().sort().join('');

    scheduleWorker.onmessage = (entry) => {
      const { success, data, error } = entry.data;

      clearInterval(genTimerInterval);

      const loadingResults = document.getElementById('loading-overlay-results');
      if (success) {
        similarShapeCombinations = data.similarShapeCombinations;
        // Continue rendering as before
        loadingStatus.textContent = 'Rendering table...';
        currentStart = 0;

        setTimeout(() => {
          renderTable(data.generatedSchedules, rawProfs, strict, forbiddenSlots);
        }, 0);

        loadingResults.classList.add('hidden');
        enableButtons(fetchBtn, clearBtn, switchViewBtn, showSimilarBtn);

      } else {
        console.error('Worker error:', error);
        status.textContent = 'Error: ' + error;
        // Don't leave a previous successful run's data behind for "Show Similar" to render
        similarShapeCombinations = new Map();
        loadingResults.classList.add('hidden');
        enableButtons(fetchBtn, clearBtn, switchViewBtn, showSimilarBtn);
      }
    };
    
    scheduleWorker.onerror = e => {
      console.error(
        '🛑 Worker load/import error:',
        'message=', e.message,
        'filename=', e.filename,
        'lineno=', e.lineno,
        'colno=', e.colno
      );
    };
    scheduleWorker.onmessageerror = e => {
      console.error('🛑 Worker message error:', e);
    };

    // Show a live elapsed-time counter spanning the whole flow (fetching/
    // processing URLs through generating schedules), since either step can
    // be the slow one and generation alone can be too fast to notice.
    clearInterval(genTimerInterval);
    const genStartTime = performance.now();
    let genPhase = 'Starting...';
    const renderGenPhase = () => {
      const elapsed = ((performance.now() - genStartTime) / 1000).toFixed(1);
      loadingStatus.textContent = `${genPhase} (${elapsed}s)`;
    };
    renderGenPhase();
    genTimerInterval = setInterval(renderGenPhase, 100);

    try {
      // Get HTML pages for each course URL and scrape each table
      const crscraper = await scrapeCourseUrls(urls, text => {
        genPhase = text;
        renderGenPhase();
      });
      lastScrapedData = crscraper.data;
      downloadCsvBtn.disabled = false;

      // Migrated this into a scheduleWorker
      // const scheduleGenerator = new ScheduleGenerator(crscraper.data);
      // const generatedSchedules = scheduleGenerator.generateSchedules();

      genPhase = 'Generating schedules...';
      renderGenPhase();

      const preferredSections = getPreferredSections();
      console.log('preferredSections', preferredSections);

      scheduleWorker.postMessage({
        type: 'GENERATE_SCHEDULES',
        payload: { scrapedData: crscraper.data, forbiddenSlots: forbiddenSlots, rawProfs: rawProfs, strict: strict, preferredSections: preferredSections }
      });


    } catch (err) {
      console.error(err);
      status.textContent = 'Error: ' + err.message;
      clearInterval(genTimerInterval);
      loadingResults.classList.add('hidden');
      enableButtons(fetchBtn, clearBtn, switchViewBtn, showSimilarBtn);
    }
  });

  function renderTable(groups, rawProfs, strict, forbiddenSlots) {
    lastArgs = [groups, rawProfs, strict, forbiddenSlots];

    // For the toggle button 'Switch to visual or table view'
    const renderChunkFunction = isVisual ? renderVisualChunk : renderTableChunk;

    const filtered = groups;

    if (filtered.length === 0 || similarShapeCombinations.size === 0) {
      results.innerHTML = '<p>⚠️ No matching combinations found.</p>';
      return;
    }

    results.scrollTop = 0; // This fixes the not resetting the scroll to top bug!
    results.innerHTML = `
        <div id="loading-overlay-results" class="hidden">
          <div class="spinner"></div>
          <span id="loading-status-results">Loading...</span>
        </div>
      `; // Clear everything by showing loading animation

    const loadingResults = document.getElementById('loading-overlay-results');
    const loadingStatus = document.getElementById('loading-status-results');

    // Show loading animation
    loadingResults.classList.remove('hidden');

    setTimeout(() => {
      // Append the table first
      currentStart = 0;

      // Show the sentinel once, at the very bottom of the content
      sentinel = document.createElement('div');
      sentinel.id = 'load-sentinel';
      results.appendChild(sentinel);

      // Set up the IntersectionObserver
      const options = {
        root: results, // Watch within scrollable `#results`
        rootMargin: '0px',
        threshold: 1 // Sentinel must be fully in view
      };
      observer = new IntersectionObserver(entries => {
        if (entries[0].isIntersecting) { // This acts like a callback
          renderChunkFunction(filtered);
        }
      }, options);

      // Render the first <= 20 schedule combinations
      renderChunkFunction(filtered);

      // Observe the sentinel for when it's in view
      observer.observe(sentinel);

      if (groups.length === 500000) {
        status.textContent = `Maximum of ${groups.length} combinations is allowed! Try reducing number of combinations by filtering.`
      } else {
        status.textContent = `Generated ${filtered.length} combinations.`; // Show a status of how many schedule combination was generated and filtered
      }

      switchViewBtn.disabled = false;
      showSimilarBtn.disabled = false;

      loadingResults.classList.add('hidden');
    }, 0);
  }

  // Total credits and combined probability (0-1) of one schedule combination.
  // All meetings of a section (e.g. lec + lab) are one enlistment and carry the
  // same Credits/Probability, so each section is counted only once.
  function summarizeCombo(group) {
    let credits = 0;
    let probability = 1;
    group.forEach(item => {
      Object.values(item)[0].forEach(sectionObj => {
        const [meet] = Object.values(sectionObj)[0];
        if (!meet) return;
        credits += meet.Credits || 0;
        if (meet.Probability != null) probability *= Math.max(0, Number(meet.Probability)) / 100;
      });
    });
    return { credits, probability };
  }

  function renderTableChunk(groups) {
    const cols = ['Course','Section','Day','Time','Instructors','Credits','Probability'];
    const table = document.createElement('table');
    table.classList.add('sched-table');

    // Build a reusable header row (we’ll clone it for each group)
    // Basically this is template for the columns
    const headerTemplate = document.createElement('tr');
    cols.forEach(c => {
      const th = document.createElement('th');
      th.textContent = c;
      headerTemplate.appendChild(th);
    });

    // Table on top!
    results.appendChild(table);

    const end = Math.min(groups.length, currentStart + CHUNK_SIZE); // For deciding if how many to show at once initially

    for (let i = currentStart; i < end; i++) {
      const group = groups[i];

      const groupRow = table.insertRow();
      const cell = groupRow.insertCell();
      cell.colSpan = cols.length;
      cell.textContent = `Combination ${i + 1}`; 
      cell.classList.add('group-header');
      
      const headerRow = headerTemplate.cloneNode(true);
      table.appendChild(headerRow);

      const { credits: totalCredits, probability: combinedProbability } = summarizeCombo(group);

      // For each course schedule in this group, add in a row
      group.forEach(item => {
        // Drill into your nested object exactly like before:
        const courseKey = Object.keys(item)[0];
        const sectionArray = item[courseKey];

        sectionArray.forEach(sectionObj => {
          const sectionName = Object.keys(sectionObj)[0];
          const schedules = sectionObj[sectionName];

          schedules.forEach((details, meetIdx) => {
            const row = table.insertRow();
            row.insertCell().textContent = courseKey;
            row.insertCell().textContent = sectionName;
            row.insertCell().textContent = details.Day;
            row.insertCell().textContent = details.Time;

            // ---- Instructors Part ----
            // Replace this part with the RUPP part logic.
            // row.insertCell().textContent = details.Instructors;
            const instructorCell = row.insertCell();
            const rawName = details.Instructors.trim(); // Remove spaces na rin

            // For not to be a headache, let's normalize rawName into:
            // 'firstName lastName'
            // e.g. Coronel, Juan Felipe -> JuanFelipe Coronel (normalized)
            let normalized = rawName;
            if (rawName.includes(',')) {
              const parts = rawName.split(',');
              const last = parts[0].trim();
              const first = parts[1].trim();
              normalized = `${first} ${last}`
            }

            // Then, lowercase it so we can access keys from teacherMap
            // e.g. juanfelipe coronel
            const teacherKey = normalized.toLowerCase();
            const id = teacherMap.get(teacherKey);

            // Set a RUPP link
            if (id) {
              instructorCell.innerHTML = 
              `
                <a href="https://rupp.onrender.com/view/${id}" 
                  target="_blank"
                  rel="noopener noreferrer"
                  data-rupp-id="${id}">
                  ${details.Instructors}
                </a>
              `;
            } else {
              instructorCell.textContent = details.Instructors;
            }
            // ---- Instructors Part ----

            // Only on the section's first row, so the column adds up to the total
            row.insertCell().textContent = meetIdx === 0 ? details.Credits : '';

            if (details.Probability !== null) {
              row.insertCell().textContent = String(Math.floor(details.Probability * 100) / 100) + '%';
            } else {
              row.insertCell().textContent = '';
            }
          })
        })
      });

      // Insert total credits under the Credits col
      const totalCreditsRow = table.insertRow();
      const totalCreditsCell = totalCreditsRow.insertCell();
      totalCreditsCell.colSpan = cols.length - 2;
      totalCreditsCell.style.textAlign = 'right';
      totalCreditsCell.textContent = 'Total Credits:';
      const creditsValueCell = totalCreditsRow.insertCell();
      creditsValueCell.textContent = totalCredits;
      creditsValueCell.style.fontWeight = 'bold';
      totalCreditsRow.insertCell(); // Empty Probability col

      // Insert probability at the last col
      const combinedProbabilityRow = table.insertRow();
      const combinedProbabilityCell = combinedProbabilityRow.insertCell();
      combinedProbabilityCell.colSpan = cols.length - 1; // Last col
      combinedProbabilityCell.style.textAlign = 'right';
      combinedProbabilityCell.textContent = 'Combined Probability:';

      // Show actual combined probability by inserting another cell in the same row as its label
      const valueCell = combinedProbabilityRow.insertCell();
      valueCell.textContent = (combinedProbability * 100).toFixed(2) + '%';
      valueCell.style.fontWeight = 'bold';

      // Spacer
      const spacerRow = table.insertRow();
      const spacerCell = spacerRow.insertCell();
      spacerCell.colSpan = cols.length;
      spacerCell.classList.add('group-spacer');
    }

    // Start from here again
    currentStart = end;

    // IMPORTANT! Append the sentinel at the bottom after each chunk is rendered to trigger infinite scrolling everytime
    // We don't need the observer and sentinel when all schedule combination has been rendered
    if (currentStart < groups.length) {
      results.appendChild(sentinel);
    }

    if (currentStart >= groups.length) {
      observer.disconnect();
      sentinel.remove();
    }
  }

  function renderVisualChunk(groups) {
    const end = Math.min(groups.length, currentStart + CHUNK_SIZE); // For deciding how many to show at once initially

    // TODO: find more dynamic way of doing this? Hardcoded it because absolute position is a pain in the butt...
    const slotHeight = 15;
    const dayWidth = 124.19;

    for (let i = currentStart; i < end; i++) {
      const group = groups[i];

      const comboWrapper = document.createElement('div');
      comboWrapper.classList.add('combo-wrapper');

      const combinationHeader = document.createElement('div');
      combinationHeader.classList.add('combo-header');

      const combinationNumber = document.createElement('div');
      combinationNumber.classList.add('combo-number');      
      const { credits: totalCredits, probability: combinedProbability } = summarizeCombo(group);
      combinationNumber.textContent = `Combination ${i + 1} (${totalCredits} credits)`; // Shows Combination #1, #2, etc.
      combinationHeader.appendChild(combinationNumber)

      const combinedProbabilityHeader = document.createElement('div');
      combinedProbabilityHeader.classList.add('combo-probability');

      const timetableCombo = document.createElement('div');
      timetableCombo.classList.add('timetable-combo');

      // Day headers (row 1, cols 2–7)
      ['Mon','Tue','Wed','Thu','Fri','Sat'].forEach((day, idx) => {
        const dayHeader = document.createElement('div');
        dayHeader.classList.add('day-header');
        dayHeader.style.gridColumn = (idx + 2).toString(); // cols 2-7
        dayHeader.textContent = day;
        timetableCombo.appendChild(dayHeader);
      });

      // Time labels (col 1, rows 2–26)
      for (let slot = 0; slot < 25; slot++) {
        const hour = 7 + Math.floor(slot / 2)
        const min = slot % 2 ? '30' : '00'
        const ampm = hour < 12 ? 'AM' : 'PM'
        const h12 = ((hour + 11) % 12) + 1;
        const label = document.createElement('div');
        label.classList.add('time-label');
        label.style.gridRow = (slot + 2).toString();
        label.textContent = `${h12}:${min} ${ampm}`;
        timetableCombo.appendChild(label);
      }

      // Each meeting -> one block
      group.forEach(item => {
        const course = Object.keys(item)[0];
        item[course].forEach(sectionObj => {
          const section = Object.keys(sectionObj)[0];
          sectionObj[section].forEach(details => {
            const days = parseDays(details.Day);
            const [s, e] = timeToSlots(details.Time);
            const probText = (details.Probability != null) ? `${Math.round(details.Probability * 100) / 100}%` : '';

            days.forEach(fullDay => {
              const dayIdx = ['Mon','Tue','Wed','Thu','Fri','Sat'].indexOf(fullDay.slice(0, 3));
              if (dayIdx < 0) return;
              const block = document.createElement('div');
              block.classList.add('block');

              // Position horizontally by day index
              block.style.left = `${((dayIdx + 1) * dayWidth) - 67}px`;
              block.style.width = `${dayWidth - 2}px`; // account for border

              // Position vertically by start slot * slotHeight
              block.style.top = `${(s * slotHeight) - 10}px`;
              block.style.height = `${(e - s) * slotHeight}px`; // this account for how much the sched lasts
              
              block.innerHTML = `
                <strong>${course} ${section}</strong><br>
                <em>${details.Instructors}</em><br>
                <small>${probText}</small>
              `;
              timetableCombo.appendChild(block);
            });
          });
        });
      });

      // Append combined probability to combinationHeader
      combinedProbabilityHeader.textContent = 'Combined Probability: ' + (combinedProbability * 100).toFixed(2) + '%';
      combinationHeader.appendChild(combinedProbabilityHeader);
      comboWrapper.appendChild(combinationHeader);

      // Append the combo at the bottom of the container
      comboWrapper.appendChild(timetableCombo);
      results.appendChild(comboWrapper);
    }

    // Start from here again
    currentStart = end;

    // IMPORTANT! Append the sentinel at the bottom after each chunk is rendered to trigger infinite scrolling everytime
    // We don't need the observer and sentinel when all schedule combination has been rendered
    if (currentStart < groups.length) {
      results.appendChild(sentinel);
    }

    if (currentStart >= groups.length) {
      observer.disconnect();
      sentinel.remove();
    }
  }

  function renderSimilarShapeCombination() {
    let shapeSummaries = Array.from(similarShapeCombinations.entries()).map(
      ([shapeKey, groupsForShape]) => {
        const slots = shapeKey.split(',').map(pair => {
          const [day, slot] = pair.split('|');
          return { day: day, slot: parseFloat(slot) };
        });

        return { slots, groupsForShape }
      }
    );

    // Sort first before rendering
    shapeSummaries = shapeSummaries.map(({ slots, groupsForShape }) => {
      // Collect per‐course section‑probabilities, once per section
      const courseMap = new Map(); // course -> Map(section -> probability)
      groupsForShape.forEach(group => {
        group.forEach(item => {
          const course = Object.keys(item)[0];
          item[course].forEach(sectionObj => {
            const section = Object.keys(sectionObj)[0];
            const [meet] = sectionObj[section];
            if (meet && meet.Probability != null) {
              const p = Math.max(0, Number(meet.Probability)) / 100;
              if (!courseMap.has(course)) courseMap.set(course, new Map());
              courseMap.get(course).set(section, p);
            }
          });
        });
      });

      // Multiply each “at‑least‑one‑section” probability together
      let shapeProbability = 1;
      for (let sectionPs of courseMap.values()) {
        shapeProbability *= probAtLeastOne([...sectionPs.values()]);
      }

      return { slots, groupsForShape, combinedProbability: shapeProbability };
    });
    shapeSummaries.sort((a, b) => b.combinedProbability - a.combinedProbability); // Again one liner descending sort

    status.textContent = `Generated ${shapeSummaries.length} similar shape combinations.`

    // This is for having infinite scrolling
    const frag = document.createDocumentFragment();

    // TODO: Refactor this as it has almost the same functionality as renderVisualChunk (tbh I just copy pasted from renderVisualChunk)
    const end = Math.min(shapeSummaries.length, currentStart + CHUNK_SIZE); // For deciding how many to show at once initially

    const slotHeight = 15;
    const dayWidth = 124.19;

    for (let i = currentStart; i < end; i++) {
      const { groupsForShape } = shapeSummaries[i]; 
      const comboWrapper = document.createElement('div');
      comboWrapper.classList.add('combo-wrapper');

      const combinationHeader = document.createElement('div');
      combinationHeader.classList.add('combo-header');

      const combinationNumber = document.createElement('div');
      combinationNumber.classList.add('combo-number');      
      const shapeCredits = groupsForShape.map(group => summarizeCombo(group).credits);
      const minCredits = Math.min(...shapeCredits);
      const maxCredits = Math.max(...shapeCredits);
      const creditsText = minCredits === maxCredits ? minCredits : `${minCredits}-${maxCredits}`;
      combinationNumber.textContent = `Same Shape ${i + 1} (${creditsText} credits)`; // Shows Same Shape #1, #2, etc.
      combinationHeader.appendChild(combinationNumber)

      let combinedProbability = 1;

      const combinedProbabilityHeader = document.createElement('div');
      combinedProbabilityHeader.classList.add('combo-probability');

      const timetableCombo = document.createElement('div');
      timetableCombo.classList.add('timetable-combo');

      // Day headers (row 1, cols 2–7)
      ['Mon','Tue','Wed','Thu','Fri','Sat'].forEach((day, idx) => {
        const dayHeader = document.createElement('div');
        dayHeader.classList.add('day-header');
        dayHeader.style.gridColumn = (idx + 2).toString(); // cols 2-7
        dayHeader.textContent = day;
        timetableCombo.appendChild(dayHeader);
      });

      // Time labels (col 1, rows 2–26)
      for (let slot = 0; slot < 25; slot++) {
        const hour = 7 + Math.floor(slot / 2)
        const min = slot % 2 ? '30' : '00'
        const ampm = hour < 12 ? 'AM' : 'PM'
        const h12 = ((hour + 11) % 12) + 1;
        const label = document.createElement('div');
        label.classList.add('time-label');
        label.style.gridRow = (slot + 2).toString();
        label.textContent = `${h12}:${min} ${ampm}`;
        timetableCombo.appendChild(label);
      }

      // Collect all sessions in this shape
      const sessions = [];
      groupsForShape.forEach(group => {
        group.forEach(item => {
          const courseKey = Object.keys(item)[0]; // e.g. Math 23
          item[courseKey].forEach(sectionObj => {
            const sectionKey = Object.keys(sectionObj)[0]; // e.g. HV-1
            sectionObj[sectionKey].forEach(details => {
              const days = parseDays(details.Day);
              const [s,e] = timeToSlots(details.Time);
              const prob = details.Probability;
              const instructors = details.Instructors;
              days.forEach(fullDay => {
                const dayIdx = ['Mon','Tue','Wed','Thu','Fri','Sat'].indexOf(fullDay.slice(0,3));
                if (dayIdx >= 0) {
                  sessions.push({
                    dayIdx, s, e,
                    course: courseKey,
                    section: sectionKey,
                    label: `${courseKey} ${sectionKey}`,
                    probability: prob,
                    instructors: instructors
                  });
                }
              });
            });
          });
        });
      });

      // Cluster identical (dayIdx, s, e)
      const shapeMap = new Map();
      sessions.forEach(sess => {
        const key = `${sess.dayIdx}|${Math.floor(sess.s)}|${Math.ceil(sess.e)}`;
        if (!shapeMap.has(key)) {
          shapeMap.set(key, []);
        }
        // Only push if this label is not already present in the array for this key
        if (!shapeMap.get(key).some(existing => existing.label === sess.label)) {
          shapeMap.get(key).push(sess);
        }
      });

      const courseMap = new Map();
      // Draw one <div class="block"> per cluster
      for (let [key, arr] of shapeMap.entries()) {
        // Just for detecting the absolute positioning of each blocks
        const { dayIdx, s, e, course, section, label, probability } = arr[0];
        const block = document.createElement('div');
        block.classList.add('block');
        block.style.left = `${(dayIdx+1)*dayWidth - 67}px`;
        block.style.width = `${dayWidth-2}px`;
        block.style.top = `${s*slotHeight - 10}px`;
        block.style.height = `${(e-s)*slotHeight}px`;

        const sessionLabels = arr.map(x => x.label).join("\n");
        block.setAttribute('data-sessions', sessionLabels);

        // Build courseMap
        for (const sess of arr) {
          if (sess.probability === null) {
            continue;
          }

          const rawProb = Number(sess.probability);
          const courseProb = (rawProb >= 0) ? rawProb / 100 : 0;
          const courseKey = sess.course;
          const sectionKey = sess.section;

          if (!courseMap.has(courseKey)) {
            courseMap.set(courseKey, new Set());
          }
          
          courseMap.get(courseKey).add(sectionKey + '|' + courseProb);
        }

        // Show all course inside the block
        // Don't worry! In CSS, it is designed to have a scrollbar!
        block.innerHTML = arr.map(x => `<strong>${x.label} | ${x.instructors}</strong>`).join('<br><br>');
        timetableCombo.appendChild(block);
      };

      // Based from the courseMap, in which it has the structure below, we get probExactlyOne of each CourseName
      // {
      //   CourseNameA: Set('SectionA|SectionProbA', 'SectionB|SectionProbB', ...),
      //   CourseNameB: ...
      // }
      for (const [courseName, sectionSet] of courseMap.entries()) {
        // Extract probabilities from 'Section|SectionProb' strings
        const probs = Array.from(sectionSet).map(str => {
          const [section, prob] = str.split('|');
          return Number(prob);
        });
        // Calculate probability that at least one section is chosen for this course
        const courseProb = probAtLeastOne(probs);
        combinedProbability *= courseProb;
      }

      // Append combined probability to combinationHeader
      combinedProbabilityHeader.textContent = 'Combined Probability: ' + (combinedProbability * 100).toFixed(2) + '%';
      combinationHeader.appendChild(combinedProbabilityHeader);
      comboWrapper.appendChild(combinationHeader);

      // Append the combo at the bottom of the container
      comboWrapper.appendChild(timetableCombo);
      frag.appendChild(comboWrapper);
    };

    // For infinite scrolling bug
    results.append(frag);

    // Start from here again
    currentStart = end;

    // IMPORTANT! Append the sentinel at the bottom after each chunk is rendered to trigger infinite scrolling everytime
    // We don't need the observer and sentinel when all schedule combination has been rendered
    if (currentStart < shapeSummaries.length) {
      results.appendChild(sentinel);
    }

    if (currentStart >= shapeSummaries.length) {
      observer.disconnect();
      sentinel.remove();
    }
  }
});