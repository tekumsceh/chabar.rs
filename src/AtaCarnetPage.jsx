import { useEffect, useId, useMemo, useRef, useState } from "react";
import PageHeader from "./PageHeader.jsx";
import { useT } from "./i18n/I18nProvider.jsx";

const STORAGE_KEY = "ioorganize.ataCarnet.v1";
const PROFILES_KEY = "ioorganize.ataProfiles.v1";

/** Opening list from the working sheet. Carried rows sum to 43 / 216 / 1630. */
const SEED = [
  ["Behringer X32 s1400469awn", 1, 7, 100, false],
  ["Boss pedalboard manji", 1, 4, 60, true],
  ["BOSS RC 505 mkII s.b A4N1157A", 1, 4, 45, false],
  ["Kablovi", 25, 20, 125, false],
  ["Mikrofoni za bubnjeve", 10, 3, 150, false],
  ["Stalci za mikrofone", 6, 25, 75, false],
  ["TC electronic zvučna kutija", 1, 25, 65, false],
  ["Bežični mikrofon EV RE2 s.b 42290", 1, 4, 30, true],
  ["Boss pedalboard veći", 1, 6, 80, false],
  ["Cinele", 9, 15, 70, true],
  ["Eden WT 800 bas pojačalo", 1, 12, 85, false],
  ["Fender stratocaster s.b mn681706", 1, 10, 100, false],
  ["Fender stratocaster s.b MX16725473", 1, 7, 100, false],
  ["Gitara Fender Jazzbass s.b Z5039094", 1, 10, 90, true],
  ["Gitara Yamaha LL6 s.b QNL070054", 1, 4, 80, true],
  ["Hagstrom Condor s.b G15120327", 1, 7, 100, true],
  ["Hagstrom Viking s.b M09030843", 1, 10, 100, true],
  ["IEM akg sst 4500 s.b 3905H00320", 1, 3, 30, true],
  ["IEM BESound", 1, 4, 30, true],
  ["IEM shure PSM200 TransMitter s.b 23101969", 1, 1, 20, true],
  ["liliani gitara", 1, 10, 100, false],
  ["Komplet bubnjeva Yamaha", 5, 27, 300, true],
  ["Pojacalo Musicman s.b BN 12983", 1, 8, 90, true],
  ["Senheizer ew-500-g4-945", 1, 3, 30, true],
  ["Stalci za bubanj i perkusije", 10, 50, 50, true],
  ["Tasman Telecaster s.b PIN2025", 1, 7, 100, false],
  ["Timbales Matador", 2, 5, 40, false],
  ["Truba Yamaha Xeno 9335 CH s.b 90062", 1, 2, 80, true],
  ["Darabuka", 1, 7, 60, true],
  ["Djembe", 1, 10, 30, true],
  ["klarinet Buffet Crampon s.b 423367", 1, 2, 100, true],
  ["Klavijatura Korg SV1", 1, 30, 80, true],
  ["Rotatom", 3, 5, 60, false],
  ["Saxofon - J Keilwert SX 90 s.b 113800", 1, 3, 100, true],
  ["Saxofon - J Keilwert SX 90 s.b 4840", 1, 3, 100, false],
  ["Trombon ventil Yamaha", 1, 7, 50, true],
  ["Truba kornet Getzen Kapri s.b A31707", 1, 5, 50, true],
];

function seedRows() {
  return SEED.map(([name, qty, weight, value, carried]) => ({
    name,
    qty: String(qty),
    weight: String(weight),
    value: String(value),
    carried,
  }));
}

function normalizeRows(value) {
  if (!Array.isArray(value) || value.length === 0) return null;
  return value.map((row) => ({
    name: String(row?.name ?? ""),
    qty: String(row?.qty ?? ""),
    weight: String(row?.weight ?? ""),
    value: String(row?.value ?? ""),
    carried: Boolean(row?.carried),
  }));
}

function emptyRows() {
  return [{ name: "", qty: "1", weight: "", value: "", carried: false }];
}

function readLibrary() {
  try {
    const raw = localStorage.getItem(PROFILES_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return {
      profiles: parsed.profiles && typeof parsed.profiles === "object" ? parsed.profiles : {},
      vehicles: Array.isArray(parsed.vehicles) ? parsed.vehicles.map((item) => String(item)) : [],
      legacyClaimed: Boolean(parsed.legacyClaimed),
    };
  } catch {
    return { profiles: {}, vehicles: [], legacyClaimed: false };
  }
}

function writeLibrary(library) {
  try {
    localStorage.setItem(PROFILES_KEY, JSON.stringify(library));
  } catch {
    /* ignore quota */
  }
}

function legacyRows() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return normalizeRows(raw ? JSON.parse(raw) : null) || seedRows();
  } catch {
    return seedRows();
  }
}

function coverOf(saved) {
  return {
    carnetNumber: String(saved?.carnetNumber || ""),
    validUntil: String(saved?.validUntil || ""),
  };
}

const DEVELOPED_CARNET = "RS260331/NS";

function isDevelopedCarnet(value) {
  return String(value || "").replace(/\s+/g, "").toUpperCase() === DEVELOPED_CARNET;
}

function rowsAreBlank(rows) {
  return !Array.isArray(rows) || !rows.some((row) => String(row?.name || "").trim());
}

/** One-time: the carnet already issued gets the sheet we built it from. */
function fillDevelopedCarnet(library) {
  let changed = false;
  for (const profile of Object.values(library.profiles)) {
    if (!profile || typeof profile !== "object") continue;
    if (!isDevelopedCarnet(profile.carnetNumber) || !rowsAreBlank(profile.rows)) continue;
    profile.rows = seedRows();
    changed = true;
  }
  if (changed) writeLibrary(library);
}

function loadProfile(bandId) {
  const library = readLibrary();
  fillDevelopedCarnet(library);
  const saved = bandId ? library.profiles[bandId] : null;
  const savedRows = normalizeRows(saved?.rows);
  if (savedRows) {
    return {
      rows: savedRows,
      vehicle: String(saved.vehicle || ""),
      vehicles: library.vehicles,
      ...coverOf(saved),
    };
  }
  if (bandId && !library.legacyClaimed) {
    const rows = legacyRows();
    library.legacyClaimed = true;
    library.profiles[bandId] = { rows, vehicle: "", carnetNumber: "", validUntil: "" };
    writeLibrary(library);
    return { rows, vehicle: "", vehicles: library.vehicles, carnetNumber: "", validUntil: "" };
  }
  return { rows: emptyRows(), vehicle: "", vehicles: library.vehicles, carnetNumber: "", validUntil: "" };
}

function persistProfile(bandId, patch) {
  if (!bandId) return;
  const library = readLibrary();
  const previous = library.profiles[bandId] && typeof library.profiles[bandId] === "object"
    ? library.profiles[bandId]
    : {};
  library.profiles[bandId] = { ...previous, ...patch };
  writeLibrary(library);
}

function rememberVehicle(value) {
  const cleaned = String(value || "").trim().replace(/\s+/g, " ");
  if (!cleaned) return "";
  const library = readLibrary();
  const exists = library.vehicles.some((item) => item.toLowerCase() === cleaned.toLowerCase());
  if (!exists) {
    library.vehicles.unshift(cleaned);
    writeLibrary(library);
  }
  return cleaned;
}

function amount(value) {
  const number = Number(String(value).replace(",", "."));
  return Number.isFinite(number) ? number : 0;
}

function formatSum(value) {
  if (!Number.isFinite(value)) return "0";
  if (Math.abs(value - Math.round(value)) < 0.0005) return String(Math.round(value));
  return String(Math.round(value * 1000) / 1000);
}

/** 2,8,10,14-20 — a lone number stays alone; two or more in a row become first-last. */
function carriedRanges(rows) {
  const numbers = [];
  rows.forEach((row, index) => {
    if (row.carried) numbers.push(index + 1);
  });
  const parts = [];
  let start = null;
  let previous = null;
  function closeRange() {
    if (start == null) return;
    parts.push(start === previous ? String(start) : `${start}-${previous}`);
  }
  numbers.forEach((number) => {
    if (previous == null) {
      start = number;
      previous = number;
      return;
    }
    if (number === previous + 1) {
      previous = number;
      return;
    }
    closeRange();
    start = number;
    previous = number;
  });
  closeRange();
  return parts.join(",");
}

function VehicleField({ label, value, vehicles, onChange, onCommit }) {
  const listId = useId();
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const rootRef = useRef(null);
  const query = value.trim().toLowerCase();
  const matches = vehicles.filter((item) => !query || item.toLowerCase().includes(query));

  useEffect(() => {
    setActiveIndex(0);
  }, [query, open]);

  useEffect(() => {
    if (!open) return undefined;
    function onPointerDown(event) {
      if (!rootRef.current?.contains(event.target)) {
        setOpen(false);
        onCommit(value);
      }
    }
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [open, onCommit, value]);

  function move(step) {
    if (!matches.length) return;
    setActiveIndex((index) => (index + step + matches.length) % matches.length);
  }

  function commit(next) {
    const cleaned = onCommit(next);
    onChange(cleaned || next);
    setOpen(false);
  }

  function onKeyDown(event) {
    if (event.key === "Escape") {
      setOpen(false);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      commit(matches[activeIndex] || value);
      return;
    }
    const nextKey = event.key === "ArrowDown" || (event.key === "Tab" && !event.shiftKey);
    const prevKey = event.key === "ArrowUp" || (event.key === "Tab" && event.shiftKey);
    if (!open || !matches.length || (!nextKey && !prevKey)) return;
    event.preventDefault();
    move(nextKey ? 1 : -1);
  }

  return (
    <div className="ata-vehicle" ref={rootRef}>
      <label className="ata-control-label" htmlFor={listId}>{label}</label>
      <input
        id={listId}
        className="ata-vehicle-input"
        role="combobox"
        aria-expanded={open}
        aria-controls={`${listId}-list`}
        aria-autocomplete="list"
        autoComplete="off"
        value={value}
        onFocus={() => setOpen(true)}
        onClick={() => setOpen(true)}
        onChange={(event) => {
          onChange(event.target.value);
          setOpen(true);
        }}
        onKeyDown={onKeyDown}
        onBlur={() => {
          window.setTimeout(() => {
            if (!rootRef.current?.contains(document.activeElement)) onCommit(value);
          }, 0);
        }}
      />
      {open && matches.length > 0 ? (
        <ul className="ata-vehicle-list" id={`${listId}-list`} role="listbox">
          {matches.map((item, index) => (
            <li key={item}>
              <button
                type="button"
                role="option"
                aria-selected={index === activeIndex}
                className={index === activeIndex ? "is-active" : ""}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => commit(item)}
              >
                {item}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function CoverFields({ number, until, onNumber, onUntil }) {
  const t = useT();
  return (
    <>
      <label className="ata-cover-field">
        <span>{t("ata.carnetNumber")}</span>
        <input
          value={number}
          autoComplete="off"
          onChange={(event) => onNumber(event.target.value)}
        />
      </label>
      <label className="ata-cover-field">
        <span>{t("ata.carnetExpires")}</span>
        <input
          type="date"
          value={until}
          onChange={(event) => onUntil(event.target.value)}
        />
      </label>
    </>
  );
}

function CarnetIdentity({ number, until, onNumber, onUntil }) {
  const t = useT();
  const numberWidth = `${Math.max(String(number || "").trim().length, 8) + 1.5}ch`;
  return (
    <div className="ata-carnet-id">
      <input
        className="ata-carnet-id-number"
        style={{ width: numberWidth }}
        value={number}
        aria-label={t("ata.carnetNumber")}
        title={t("ata.carnetNumber")}
        autoComplete="off"
        onChange={(event) => onNumber(event.target.value)}
      />
      <input
        className="ata-carnet-id-until"
        type="date"
        value={until}
        aria-label={t("ata.carnetExpires")}
        title={t("ata.carnetExpires")}
        onChange={(event) => onUntil(event.target.value)}
      />
    </div>
  );
}

export default function AtaCarnetPage({ onBack, bandId = "", bands = [], bandLocked = false }) {
  const t = useT();
  const [pickedBandId, setPickedBandId] = useState("");
  const profileBandId = bandLocked ? bandId : (pickedBandId || bandId || bands[0]?.id || "");
  const profileBand = bands.find((band) => band.id === profileBandId) || null;
  const profileBandRef = useRef("");

  useEffect(() => {
    if (bandId) setPickedBandId(bandId);
  }, [bandId]);
  const [rows, setRows] = useState(emptyRows);
  const [vehicle, setVehicle] = useState("");
  const [vehicles, setVehicles] = useState([]);
  const [carnetNumber, setCarnetNumber] = useState("");
  const [validUntil, setValidUntil] = useState("");
  const rowsRef = useRef(rows);
  const vehicleRef = useRef(vehicle);
  const carnetNumberRef = useRef(carnetNumber);
  const validUntilRef = useRef(validUntil);
  rowsRef.current = rows;
  vehicleRef.current = vehicle;
  carnetNumberRef.current = carnetNumber;
  validUntilRef.current = validUntil;

  useEffect(() => {
    if (!profileBandId) return;
    const patch = {
      rows: rowsRef.current,
      vehicle: vehicleRef.current,
      carnetNumber: carnetNumberRef.current,
      validUntil: validUntilRef.current,
    };
    if (profileBandRef.current !== profileBandId) {
      if (profileBandRef.current) persistProfile(profileBandRef.current, patch);
      const next = loadProfile(profileBandId);
      profileBandRef.current = profileBandId;
      setRows(next.rows);
      setVehicle(next.vehicle);
      setVehicles(next.vehicles);
      setCarnetNumber(next.carnetNumber);
      setValidUntil(next.validUntil);
      return;
    }
    if (isDevelopedCarnet(carnetNumber) && rowsAreBlank(rows)) {
      const seeded = seedRows();
      setRows(seeded);
      persistProfile(profileBandId, { rows: seeded, vehicle, carnetNumber, validUntil });
      return;
    }
    persistProfile(profileBandId, {
      rows,
      vehicle,
      carnetNumber,
      validUntil,
    });
  }, [profileBandId, rows, vehicle, carnetNumber, validUntil]);

  function commitVehicle(next) {
    const cleaned = rememberVehicle(next);
    setVehicles(readLibrary().vehicles);
    setVehicle(cleaned);
    return cleaned;
  }

  const sums = useMemo(() => {
    return rows.reduce(
      (total, row) => {
        if (!row.carried) return total;
        total.qty += amount(row.qty);
        total.weight += amount(row.weight);
        total.value += amount(row.value);
        return total;
      },
      { qty: 0, weight: 0, value: 0 },
    );
  }, [rows]);

  const takenList = useMemo(() => carriedRanges(rows), [rows]);

  const nameCh = useMemo(() => {
    const longest = rows.reduce((max, row) => Math.max(max, row.name.length), 1);
    return longest + 2;
  }, [rows]);

  function updateRow(index, patch) {
    setRows((current) => current.map((row, rowIndex) => (rowIndex === index ? { ...row, ...patch } : row)));
  }

  function addRow() {
    setRows((current) => [...current, { name: "", qty: "1", weight: "", value: "", carried: false }]);
  }

  const carnetReady = Boolean(carnetNumber.trim() && /^\d{4}-\d{2}-\d{2}$/.test(validUntil));

  const profilePicker = (
    <label className="ata-profile">
      <span>{t("ata.profile")}</span>
      {bandLocked || bands.length < 2 ? (
        <strong>{profileBand?.name || ""}</strong>
      ) : (
        <select value={profileBandId} onChange={(event) => setPickedBandId(event.target.value)}>
          {bands.map((band) => (
            <option key={band.id} value={band.id}>{band.name}</option>
          ))}
        </select>
      )}
    </label>
  );

  if (!carnetReady) {
    return (
      <div className="ata-page">
        <PageHeader title={t("ata.title")} onBack={onBack} />
        <form className="ata-setup" onSubmit={(event) => event.preventDefault()}>
          {profilePicker}
          <p>{t("ata.carnetHint")}</p>
          <CoverFields
            number={carnetNumber}
            until={validUntil}
            onNumber={setCarnetNumber}
            onUntil={setValidUntil}
          />
        </form>
      </div>
    );
  }

  return (
    <div className="ata-page">
      <PageHeader title={t("ata.title")} onBack={onBack}>
        <CarnetIdentity
          number={carnetNumber}
          until={validUntil}
          onNumber={setCarnetNumber}
          onUntil={setValidUntil}
        />
      </PageHeader>
      <div className="ata-body">
        <div className="ata-sheet-scroll">
        <table className="ata-sheet" style={{ "--ata-name": `${nameCh}ch` }}>
          <colgroup>
            <col className="ata-col-no" />
            <col className="ata-col-name" />
            <col className="ata-col-num" />
            <col className="ata-col-num" />
            <col className="ata-col-num" />
            <col className="ata-col-carry" />
          </colgroup>
          <thead>
            <tr>
              <th className="ata-col-no" scope="col">
                <span className="sr-only">{t("ata.col.no")}</span>
              </th>
              <th className="ata-col-name" scope="col">{t("ata.col.name")}</th>
              <th className="ata-col-num" scope="col">{t("ata.col.qty")}</th>
              <th className="ata-col-num" scope="col">{t("ata.col.weight")}</th>
              <th className="ata-col-num" scope="col">{t("ata.col.value")}</th>
              <th className="ata-col-carry" scope="col">{t("ata.col.carry")}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row, index) => {
              const itemNo = index + 1;
              return (
                <tr key={itemNo}>
                  <th className="ata-no" scope="row">{itemNo}</th>
                  <td className="ata-name-cell">
                    <input
                      className="ata-cell"
                      value={row.name}
                      aria-label={`${t("ata.col.name")} ${itemNo}`}
                      onChange={(event) => updateRow(index, { name: event.target.value })}
                    />
                  </td>
                  <td>
                    <input
                      className="ata-cell ata-cell-num"
                      inputMode="decimal"
                      value={row.qty}
                      aria-label={`${t("ata.col.qty")} ${itemNo}`}
                      onChange={(event) => updateRow(index, { qty: event.target.value })}
                    />
                  </td>
                  <td>
                    <input
                      className="ata-cell ata-cell-num"
                      inputMode="decimal"
                      value={row.weight}
                      aria-label={`${t("ata.col.weight")} ${itemNo}`}
                      onChange={(event) => updateRow(index, { weight: event.target.value })}
                    />
                  </td>
                  <td>
                    <input
                      className="ata-cell ata-cell-num"
                      inputMode="decimal"
                      value={row.value}
                      aria-label={`${t("ata.col.value")} ${itemNo}`}
                      onChange={(event) => updateRow(index, { value: event.target.value })}
                    />
                  </td>
                  <td className="ata-carry-cell">
                    <button
                      type="button"
                      className={`ata-diode ${row.carried ? "is-on" : "is-off"}`}
                      aria-pressed={row.carried}
                      aria-label={`${t("ata.col.carry")} ${itemNo}`}
                      title={row.carried ? t("ata.carryOn") : t("ata.carryOff")}
                      onClick={() => updateRow(index, { carried: !row.carried })}
                    />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        </div>
        <section className="ata-control" aria-label={t("ata.control")}>
          <h2 className="ata-control-title">{t("ata.control")}</h2>
          {profilePicker}
          <div className="ata-control-sums">
            <div className="ata-control-sum">
              <span>{t("ata.col.qty")}</span>
              <strong>{formatSum(sums.qty)}</strong>
            </div>
            <div className="ata-control-sum">
              <span>{t("ata.col.weight")}</span>
              <strong>{formatSum(sums.weight)}</strong>
            </div>
            <div className="ata-control-sum">
              <span>{t("ata.col.value")}</span>
              <strong>{formatSum(sums.value)}</strong>
            </div>
          </div>
          <VehicleField
            label={t("ata.vehicle")}
            value={vehicle}
            vehicles={vehicles}
            onChange={setVehicle}
            onCommit={commitVehicle}
          />
          <p className="ata-control-label">{t("ata.takenList")}</p>
          <p className="ata-control-list">{takenList}</p>
        </section>
      </div>
      <button type="button" className="ata-add-row" onClick={addRow}>
        {t("ata.addRow")}
      </button>
    </div>
  );
}
