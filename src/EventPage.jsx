import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import {
  formatEur,
  formatScheduleDateParts,
  fromIsoDate,
  numberValue,
  parseDate,
  startOfToday,
  toIsoDate,
} from "./calculations.js";
import { useConfirm } from "./confirmDialog.jsx";
import FieldSelect from "./FieldSelect.jsx";
import EventDayDetails from "./EventDayDetails.jsx";
import EventRackStubPanel from "./EventRackStubPanel.jsx";
import FadeScroll from "./FadeScroll.jsx";
import { api } from "./api.js";
import { parseMapsVenueInput, resolveMapsUrl } from "./mapsLink.js";
import { useI18n, useT } from "./i18n/I18nProvider.jsx";
import { countryOptions } from "../shared/countries.js";
import {
  buildDuplicateConfirmMessage,
  findScheduleDuplicates,
  hasScheduleDuplicates,
  sameCalendarDay,
} from "./scheduleConflicts.js";

const TechnicalRiderPanel = lazy(() => import("./TechnicalRiderPanel.jsx"));
const SetListPanel = lazy(() => import("./SetListPanel.jsx"));
const EventFinancePanel = lazy(() => import("./EventFinancePanel.jsx"));
const EventExpensesPanel = lazy(() => import("./EventExpensesPanel.jsx"));
const EventFinanceAuditPanel = lazy(() => import("./EventFinanceAuditPanel.jsx"));

function PanelFallback() {
  const t = useT();
  return <p className="event-panel-loading">{t("common.loading")}</p>;
}

const TABS = [
  { id: "osnovno", labelKey: "event.tab.osnovno" },
  { id: "tehnicki", labelKey: "event.tab.tehnicki" },
  { id: "show", labelKey: "event.tab.show" },
  { id: "finansije", labelKey: "event.tab.finansije", leadOnly: true },
];

const TECH_SUBTABS = [
  { id: "technical-rider", labelKey: "event.sub.technical" },
  { id: "hospitality-rider", labelKey: "event.sub.hospitality" },
  { id: "lighting-rider", labelKey: "event.sub.lighting" },
  { id: "stage-plot", labelKey: "event.sub.stage" },
];

const SHOW_SUBTABS = [
  { id: "set-lists", labelKey: "event.sub.setlists" },
  { id: "visuals", labelKey: "event.sub.visuals" },
];

const EMPTY_FINANCE_MEMBERS = [];
const EMPTY_FINANCE_EXPENSES = [];

export default function EventPage({
  event,
  band = null,
  bands = [],
  events = [],
  profile = null,
  onBack,
  onUpdate,
  onViewerFeeChange,
  onRefreshSchedule,
  leaveSignal = 0,
  showToast,
  initialTab = "osnovno",
  initialTechSubTab = "",
  initialShowSubTab = "",
}) {
  const { t, locale } = useI18n();
  const { confirm } = useConfirm();
  const [tab, setTab] = useState("osnovno");
  const [techSubTab, setTechSubTab] = useState(TECH_SUBTABS[0].id);
  const [techRiderMounted, setTechRiderMounted] = useState(false);
  const [showSubTab, setShowSubTab] = useState(SHOW_SUBTABS[0].id);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState("");
  const [form, setForm] = useState(() => formFromEvent(event));
  const [initialForm, setInitialForm] = useState(() => formFromEvent(event));
  const [financeBundle, setFinanceBundle] = useState(null);
  const [financeLoading, setFinanceLoading] = useState(false);
  const [financeError, setFinanceError] = useState("");
  const [financeAuditRefresh, setFinanceAuditRefresh] = useState(0);

  function bumpFinanceAudit() {
    setFinanceAuditRefresh((value) => value + 1);
  }
  const lastLeaveSignalRef = useRef(leaveSignal);
  const dirtyRef = useRef(false);
  const formRef = useRef(form);
  const initialFormRef = useRef(initialForm);
  const savingRef = useRef(saving);
  const eventRef = useRef(event);
  const backRef = useRef(null);
  const dayDetailsRef = useRef(null);
  const committingRef = useRef(false);
  const commitPromiseRef = useRef(null);

  useEffect(() => {
    backRef.current?.focus({ preventScroll: true });
    const nextTab = initialTab || "osnovno";
    const nextTech = initialTechSubTab || TECH_SUBTABS[0].id;
    const nextShow = initialShowSubTab || SHOW_SUBTABS[0].id;
    setTab(nextTab);
    setTechSubTab(nextTech);
    setTechRiderMounted(nextTech === "technical-rider" || nextTab === "tehnicki");
    setShowSubTab(nextShow);
  }, [event?.id, initialTab, initialTechSubTab, initialShowSubTab]);

  useEffect(() => {
    if (techSubTab === "technical-rider") setTechRiderMounted(true);
  }, [techSubTab]);

  // Load the rider module only when that subtab is opened.
  useEffect(() => {
    if (tab !== "tehnicki" || techSubTab !== "technical-rider") return undefined;
    const id = event?.id;
    const bandKey = event?.bandId || band?.id || "";
    if (!id || !bandKey) return undefined;
    let cancelled = false;
    import("./TechnicalRiderPanel.jsx").then((mod) => {
      if (!cancelled) mod.prefetchTechRider(id, bandKey);
    });
    return () => {
      cancelled = true;
    };
  }, [tab, techSubTab, event?.id, event?.bandId, band?.id]);

  const memberRole = band?.memberRole || "member";
  const isGroupBand = band?.kind === "group";
  /** Owner/lead may open Finansije (personal = own fee + expenses; group = member roster). */
  const canSeeFinance = memberRole === "owner" || memberRole === "lead";
  /** Multi-member honorari only on group bands (band admin tools). */
  const canManageMemberFees = canSeeFinance && isGroupBand;
  const financeBandId = event?.bandId || band?.id || "";
  const viewerUserId = profile?.id || "";
  const visibleTabs = useMemo(
    () => TABS.filter((item) => !item.leadOnly || canSeeFinance),
    [canSeeFinance],
  );

  const financeMembers = useMemo(() => {
    const list = financeBundle?.members ?? EMPTY_FINANCE_MEMBERS;
    if (canManageMemberFees) return list;
    if (!viewerUserId) return list.slice(0, 1);
    return list.filter((member) => member.id === viewerUserId);
  }, [financeBundle?.members, canManageMemberFees, viewerUserId]);

  // Edit lock matches server: calendar today (not finance asOfDate).
  const parsedDate = parseDate(event?.date);
  const hasDate = Boolean(String(event?.date || "").trim());
  const locked =
    hasDate && !Number.isNaN(parsedDate.getTime()) && parsedDate.getTime() < startOfToday().getTime();

  const dateParts = formatScheduleDateParts(event?.date);
  const minEditableDateIso = (() => {
    const today = startOfToday();
    return `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
  })();
  const myFee = numberValue(event?.priceEur);
  const hasFee = myFee > 0;
  const bandName = band?.name || event?.bandName || "—";
  const dayDetailsBandId = event?.bandId || band?.id || "";
  const bandOptions = useMemo(
    () =>
      (bands || []).map((item) => ({
        id: item.id,
        label: `${item.name}${item.kind === "personal" ? ` ${t("event.personalSuffix")}` : ""}`,
      })),
    [bands, t],
  );

  const isDirty =
    form.bandId !== initialForm.bandId ||
    form.date !== initialForm.date ||
    form.city !== initialForm.city ||
    form.venue !== initialForm.venue ||
    form.mapsUrl !== initialForm.mapsUrl ||
    form.note !== initialForm.note ||
    form.country !== initialForm.country;

  dirtyRef.current = isDirty;
  formRef.current = form;
  initialFormRef.current = initialForm;
  savingRef.current = saving;
  eventRef.current = event;

  useEffect(() => {
    const next = formFromEvent(event);
    setForm(next);
    setInitialForm(next);
    setFormError("");
  }, [event?.id, event?.bandId, event?.date, event?.city, event?.venue, event?.mapsUrl, event?.note, event?.country, event?.priceEur]);

  useEffect(() => {
    if (tab === "finansije" && !canSeeFinance) setTab("osnovno");
  }, [tab, canSeeFinance]);

  // Prefetch honorari + troškovi as soon as the date opens (owner/lead).
  useEffect(() => {
    if (!canSeeFinance || !event?.id || !financeBandId) {
      setFinanceBundle(null);
      setFinanceError("");
      setFinanceLoading(false);
      return undefined;
    }

    let cancelled = false;
    setFinanceLoading(true);
    setFinanceError("");
    setFinanceBundle(null);

    api(`/api/events/${event.id}/finance`, { bandId: financeBandId })
      .then((data) => {
        if (cancelled) return;
        setFinanceBundle(data);
      })
      .catch((requestError) => {
        if (cancelled) return;
        setFinanceError(requestError.message || t("event.financeLoadFail"));
        setFinanceBundle(null);
      })
      .finally(() => {
        if (!cancelled) setFinanceLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [canSeeFinance, event?.id, financeBandId, t]);

  useEffect(() => {
    if (leaveSignal === lastLeaveSignalRef.current) return;
    lastLeaveSignalRef.current = leaveSignal;
    void requestLeave();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only react to nav leave signals
  }, [leaveSignal]);

  function updateForm(field, value) {
    setForm((current) => ({ ...current, [field]: value }));
    if (formError) setFormError("");
  }

  function revertOsnovno() {
    const snapshot = initialFormRef.current;
    setForm({ ...snapshot });
    dayDetailsRef.current?.revert();
    setFormError("");
  }

  function validateForm(current) {
    const bandId = String(current.bandId || "").trim();
    const date = String(current.date || "").trim();
    const city = String(current.city || "").trim();
    const venue = String(current.venue || "").trim();
    const mapsUrl = String(current.mapsUrl || "").trim();
    const note = String(current.note || "").trim();
    const country = String(current.country || "").trim().toUpperCase();

    if (!bandId) return { error: t("event.validation.band") };
    if (!date) return { error: t("event.validation.dateRequired") };
    const parsed = parseDate(date);
    if (Number.isNaN(parsed.getTime())) {
      return { error: t("event.validation.dateInvalid") };
    }
    if (parsed.getTime() < startOfToday().getTime()) {
      return { error: t("event.validation.datePast") };
    }
    if (!city && !venue && !mapsUrl && !note) {
      return { error: t("event.validation.minField") };
    }
    return { bandId, date, city, venue, mapsUrl, note, country };
  }

  function applyMapsLinkInput(raw) {
    const parsed = parseMapsVenueInput(raw);
    setForm((current) => ({
      ...current,
      mapsUrl: parsed.isMapsLink ? parsed.mapsUrl : String(raw || "").trim(),
    }));
  }

  async function persistEdit() {
    if (savingRef.current || locked) return false;
    const current = formRef.current;
    const validated = validateForm(current);
    if (validated.error) {
      setFormError(validated.error);
      setTab("osnovno");
      return false;
    }

    const { bandId, date, city, venue, mapsUrl, note, country } = validated;
    if (!dirtyRef.current) return true;

    const initial = initialFormRef.current;
    const dateOrBandChanged =
      bandId !== initial.bandId ||
      !sameCalendarDay(date, initial.date);
    if (dateOrBandChanged) {
      const duplicates = findScheduleDuplicates({
        events,
        bandId,
        date,
        excludeEventId: eventRef.current?.id,
      });
      if (hasScheduleDuplicates(duplicates)) {
        const proceed = await confirm({
          title: t("schedule.duplicateTitle"),
          message: buildDuplicateConfirmMessage(t, { ...duplicates, date }),
          confirmLabel: t("schedule.duplicateProceed"),
          cancelLabel: t("common.cancel"),
          danger: true,
        });
        if (!proceed) return false;
      }
    }

    try {
      setSaving(true);
      setFormError("");
      await onUpdate?.(eventRef.current.id, { bandId, date, city, venue, mapsUrl, note, country });
      const next = { bandId, date, city, venue, mapsUrl, note, country };
      setInitialForm(next);
      setForm(next);
      return true;
    } catch (error) {
      setFormError(error.message || t("event.saveFail"));
      setTab("osnovno");
      return false;
    } finally {
      setSaving(false);
    }
  }

  async function commitOsnovno({ askConfirm = true } = {}) {
    if (savingRef.current) return false;
    if (locked) return true;
    if (commitPromiseRef.current) return commitPromiseRef.current;

    const eventDirty = dirtyRef.current;
    const dayDirty = Boolean(dayDetailsRef.current?.isDirty());
    if (!eventDirty && !dayDirty) return true;

    const run = (async () => {
      committingRef.current = true;
      try {
        if (askConfirm) {
          const current = formRef.current;
          const confirmed = await confirm({
            title: t("event.saveConfirmTitle"),
            message: `${current.date}${current.city ? ` — ${current.city}` : ""}`,
            confirmLabel: t("common.save"),
            cancelLabel: t("common.cancel"),
          });
          if (!confirmed) {
            revertOsnovno();
            return false;
          }
        }

        if (eventDirty) {
          const saved = await persistEdit();
          if (!saved) return false;
        }
        if (dayDetailsRef.current?.isDirty()) {
          const savedDay = await dayDetailsRef.current.save();
          if (!savedDay) return false;
        }
        showToast?.(t("event.saveOk"));
        return true;
      } finally {
        committingRef.current = false;
      }
    })();

    commitPromiseRef.current = run;
    try {
      return await run;
    } finally {
      commitPromiseRef.current = null;
    }
  }

  function handleOsnovnoBlur(blurEvent) {
    if (locked) return;
    const next = blurEvent.relatedTarget;
    if (next && blurEvent.currentTarget.contains(next)) return;
    void commitOsnovno({ askConfirm: true });
  }

  /** Back / Raspored: confirm + autosave when Osnovno is dirty. */
  async function requestLeave() {
    if (savingRef.current) return false;
    const saved = await commitOsnovno({ askConfirm: true });
    if (!saved) return false;
    onBack?.();
    return true;
  }

  async function requestBack() {
    await requestLeave();
  }

  function handleOsnovnoSubmit(submitEvent) {
    submitEvent.preventDefault();
    void commitOsnovno({ askConfirm: true });
  }

  if (!event) {
    return (
      <div className="event-page">
        <header className="event-page-head">
          <button
            type="button"
            ref={backRef}
            className="event-page-back"
            aria-label={t("common.back")}
            title={t("common.back")}
            onClick={onBack}
          >
            <ChevronLeftIcon />
          </button>
          <div className="event-page-title-wrap">
            <h2 className="event-page-title">{t("event.notFound")}</h2>
          </div>
        </header>
        <p className="raspored-empty">{t("event.notFoundHint")}</p>
      </div>
    );
  }

  return (
    <div className="event-page">
      <header className="event-page-head">
        <button
          type="button"
          ref={backRef}
          className="event-page-back"
          aria-label={t("event.back")}
          title={t("event.back")}
          onClick={requestBack}
        >
          <ChevronLeftIcon />
        </button>
        <div className="event-page-title-wrap">
          <h2 className="event-page-title">
            {dateParts.day}
            {dateParts.month ? ` ${dateParts.month}` : ""}
            {event.city ? ` · ${event.city}` : ""}
          </h2>
          <p className="event-page-band">{bandName}</p>
          {event.venue || event.mapsUrl ? (
            <p className="event-page-sub">
              <VenueWithMaps venue={event.venue} city={event.city} mapsUrl={event.mapsUrl} />
            </p>
          ) : null}
        </div>
        {locked ? (
          <span className="event-page-lock" title={t("event.lockedTitle")} aria-label={t("event.lockedAria")}>
            <LockIcon />
          </span>
        ) : null}
      </header>

      <div className="event-page-tabs-shell">
          <div className="event-page-tabs" role="tablist" aria-label={t("event.tabSections")}>
            {visibleTabs.map((item) => (
              <button
                key={item.id}
                type="button"
                role="tab"
                id={`event-tab-${item.id}`}
                className={`event-page-tab ${tab === item.id ? "is-active" : ""}`}
                aria-selected={tab === item.id}
                aria-controls={`event-tabpanel-${item.id}`}
                onClick={() => setTab(item.id)}
              >
                {t(item.labelKey)}
              </button>
            ))}
          </div>

      <section
          id="event-tabpanel-osnovno"
          className="event-page-panel"
          role="tabpanel"
          aria-labelledby="event-tab-osnovno"
          hidden={tab !== "osnovno"}
        >
          <FadeScroll viewportClassName="event-page-panel-scroll">
          <div className="event-page-osnovno-stack" onBlur={handleOsnovnoBlur}>
            <form className="event-page-form termin-form" onSubmit={handleOsnovnoSubmit}>
              <label htmlFor="eventBand" className="termin-form-full">
                {t("event.bandPersonal")}
                <FieldSelect
                  id="eventBand"
                  label={t("event.bandPersonal")}
                  value={form.bandId}
                  placeholder={t("common.choose")}
                  required
                  disabled={locked || saving}
                  options={bandOptions}
                  onChange={(id) => updateForm("bandId", id)}
                />
              </label>
              <label htmlFor="eventDate" className="termin-form-full">
                {t("schedule.date")}
                <input
                  id="eventDate"
                  name="eventDate"
                  type="date"
                  min={minEditableDateIso}
                  value={toIsoDate(form.date)}
                  onChange={(e) => updateForm("date", fromIsoDate(e.target.value))}
                  required
                  disabled={locked || saving}
                />
              </label>
              <label htmlFor="eventCountry" className="termin-form-full">
                {t("event.country")}
                <FieldSelect
                  id="eventCountry"
                  label={t("event.country")}
                  value={form.country || ""}
                  options={countryOptions(locale)}
                  onChange={(id) => updateForm("country", id)}
                  placeholder={t("common.choose")}
                  disabled={locked || saving}
                  searchable
                  portal
                />
              </label>
              <label htmlFor="eventCity">
                {t("event.form.city")}
                <input
                  id="eventCity"
                  name="eventCity"
                  type="text"
                  placeholder={t("event.cityPlaceholder")}
                  value={form.city}
                  onChange={(e) => updateForm("city", e.target.value)}
                  autoComplete="address-level2"
                  disabled={locked || saving}
                />
              </label>
              <label htmlFor="eventVenue">
                {t("event.form.venue")}
                <input
                  id="eventVenue"
                  name="eventVenue"
                  type="text"
                  placeholder={t("event.venuePlaceholder")}
                  value={form.venue}
                  onChange={(e) => updateForm("venue", e.target.value)}
                  autoComplete="organization"
                  disabled={locked || saving}
                />
              </label>
              <label htmlFor="eventMapsUrl" className="termin-form-full">
                {t("event.mapsUrl")}
                <input
                  id="eventMapsUrl"
                  name="eventMapsUrl"
                  type="url"
                  inputMode="url"
                  placeholder={t("event.mapsUrlPlaceholder")}
                  value={form.mapsUrl}
                  onChange={(e) => applyMapsLinkInput(e.target.value)}
                  onPaste={(e) => {
                    const pasted = e.clipboardData?.getData("text");
                    if (!pasted) return;
                    const parsed = parseMapsVenueInput(pasted);
                    if (!parsed.isMapsLink) return;
                    e.preventDefault();
                    applyMapsLinkInput(pasted);
                  }}
                  autoComplete="off"
                  disabled={locked || saving}
                />
              </label>
              {form.mapsUrl ? (
                <p className="event-venue-maps-hint termin-form-full">
                  {t("event.mapsPinHint")}
                  {locked ? null : (
                    <button
                      type="button"
                      className="event-venue-maps-clear"
                      onClick={() => setForm((current) => ({ ...current, mapsUrl: "" }))}
                    >
                      {t("event.remove")}
                    </button>
                  )}
                </p>
              ) : null}
              <label className="termin-form-full" htmlFor="eventNote">
                {t("event.note")}
                <input
                  id="eventNote"
                  name="eventNote"
                  type="text"
                  placeholder={t("event.notePlaceholder")}
                  value={form.note}
                  onChange={(e) => updateForm("note", e.target.value)}
                  autoComplete="off"
                  disabled={locked || saving}
                />
              </label>

              <div className="event-page-fee termin-form-full" aria-label={t("event.myFee")}>
                <span className="event-page-fee-label">{t("event.myFee")}</span>
                <strong>{hasFee ? formatEur(myFee) : "—"}</strong>
              </div>

              {formError ? <div className="app-alert termin-form-full">{formError}</div> : null}
              {locked ? <p className="event-page-lock-note termin-form-full">{t("event.locked")}</p> : null}
            </form>

            <h3 className="event-page-section-title">
              <span>{t("event.timeSchedule")}</span>
            </h3>
            <EventDayDetails
              ref={dayDetailsRef}
              eventId={event.id}
              bandId={dayDetailsBandId}
              readOnly={locked}
              showToast={showToast}
            />
          </div>
          </FadeScroll>
        </section>

      {tab === "tehnicki" ? (
        <section
          id="event-tabpanel-tehnicki"
          className="event-page-panel"
          role="tabpanel"
          aria-labelledby="event-tab-tehnicki"
        >
          <div className="event-page-subtabs" role="tablist" aria-label={t("event.techParts")}>
            {TECH_SUBTABS.map((item) => (
              <button
                key={item.id}
                type="button"
                role="tab"
                id={`event-tech-tab-${item.id}`}
                className={`event-page-subtab ${techSubTab === item.id ? "is-active" : ""}`}
                aria-selected={techSubTab === item.id}
                aria-controls={`event-tech-panel-${item.id}`}
                onClick={() => setTechSubTab(item.id)}
              >
                {t(item.labelKey)}
              </button>
            ))}
          </div>
          <FadeScroll viewportClassName="event-page-panel-scroll">
            {TECH_SUBTABS.map((item) => {
              const isActive = techSubTab === item.id;
              const keepRider = item.id === "technical-rider" && techRiderMounted;
              if (!isActive && !keepRider) return null;
              return (
                <div
                  key={item.id}
                  id={`event-tech-panel-${item.id}`}
                  role="tabpanel"
                  aria-labelledby={`event-tech-tab-${item.id}`}
                  hidden={!isActive}
                >
                  {item.id === "technical-rider" ? (
                    <Suspense fallback={<PanelFallback />}>
                    <TechnicalRiderPanel
                      eventId={event.id}
                      bandId={financeBandId}
                      readOnly={locked}
                      showToast={showToast}
                    />
                    </Suspense>
                  ) : (
                    <EventRackStubPanel panelId={item.id} readOnly={locked} showToast={showToast} />
                  )}
                </div>
              );
            })}
          </FadeScroll>
        </section>
      ) : null}

      {tab === "show" ? (
        <section
          id="event-tabpanel-show"
          className="event-page-panel"
          role="tabpanel"
          aria-labelledby="event-tab-show"
        >
          <div className="event-page-subtabs" role="tablist" aria-label={t("event.showParts")}>
            {SHOW_SUBTABS.map((item) => (
              <button
                key={item.id}
                type="button"
                role="tab"
                id={`event-show-tab-${item.id}`}
                className={`event-page-subtab ${showSubTab === item.id ? "is-active" : ""}`}
                aria-selected={showSubTab === item.id}
                aria-controls={`event-show-panel-${item.id}`}
                onClick={() => setShowSubTab(item.id)}
              >
                {t(item.labelKey)}
              </button>
            ))}
          </div>
          <FadeScroll viewportClassName="event-page-panel-scroll">
            {SHOW_SUBTABS.map((item) =>
              showSubTab === item.id ? (
                <div
                  key={item.id}
                  id={`event-show-panel-${item.id}`}
                  role="tabpanel"
                  aria-labelledby={`event-show-tab-${item.id}`}
                >
                  {item.id === "set-lists" ? (
                    <Suspense fallback={<PanelFallback />}>
                    <SetListPanel
                      eventId={event.id}
                      bandId={financeBandId}
                      readOnly={locked}
                      showToast={showToast}
                    />
                    </Suspense>
                  ) : (
                    <EventRackStubPanel panelId={item.id} readOnly={locked} showToast={showToast} />
                  )}
                </div>
              ) : null,
            )}
          </FadeScroll>
        </section>
      ) : null}

      {canSeeFinance ? (
        <section
          id="event-tabpanel-finansije"
          className="event-page-panel event-page-finance"
          role="tabpanel"
          aria-labelledby="event-tab-finansije"
          hidden={tab !== "finansije"}
        >
          <FadeScroll viewportClassName="event-page-panel-scroll">
          {tab === "finansije" ? (
          <Suspense fallback={<PanelFallback />}>
          <h3 className="event-page-section-title">
            <HonorarIcon />
            <span>{canManageMemberFees ? t("finance.fees") : t("event.myFee")}</span>
          </h3>
          <EventFinancePanel
            eventId={event.id}
            bandId={financeBandId}
            readOnly={locked}
            showToast={showToast}
            solo={!canManageMemberFees}
            members={financeMembers}
            loading={financeLoading}
            error={financeError}
            onChanged={async (memberId, priceEur) => {
              if (memberId != null && priceEur != null) {
                setFinanceBundle((current) =>
                  current
                    ? {
                        ...current,
                        members: current.members.map((member) =>
                          member.id === memberId ? { ...member, priceEur } : member,
                        ),
                      }
                    : current,
                );
                if (memberId === viewerUserId) onViewerFeeChange?.(event.id, priceEur);
              } else {
                const data = await api(`/api/events/${event.id}/finance`, {
                  bandId: financeBandId,
                });
                setFinanceBundle(data);
                const mine = data.members?.find((member) => member.id === viewerUserId);
                if (mine) onViewerFeeChange?.(event.id, mine.priceEur);
              }
              await onRefreshSchedule?.(financeBandId);
              bumpFinanceAudit();
            }}
            onDefaultChanged={async (memberId, defaultPriceEur) => {
              setFinanceBundle((current) =>
                current
                  ? {
                      ...current,
                      members: current.members.map((member) =>
                        member.id === memberId ? { ...member, defaultPriceEur } : member,
                      ),
                    }
                  : current,
              );
            }}
          />
          <EventExpensesPanel
            eventId={event.id}
            bandId={financeBandId}
            readOnly={locked}
            showToast={showToast}
            members={financeMembers}
            expenses={financeBundle?.expenses ?? EMPTY_FINANCE_EXPENSES}
            currencies={financeBundle?.currencies ?? null}
            loading={financeLoading}
            error={financeError}
            onExpensesChange={(next) => {
              setFinanceBundle((current) =>
                current ? { ...current, expenses: next } : current,
              );
            }}
            onChanged={async () => {
              await onRefreshSchedule?.(financeBandId);
              bumpFinanceAudit();
            }}
          />
          <EventFinanceAuditPanel
            eventId={event.id}
            bandId={financeBandId}
            refreshKey={financeAuditRefresh}
          />
          </Suspense>
          ) : null}
          </FadeScroll>
        </section>
      ) : null}
        </div>
    </div>
  );
}

function formFromEvent(event) {
  return {
    bandId: event?.bandId || "",
    date: event?.date || "",
    city: event?.city || "",
    venue: event?.venue || "",
    mapsUrl: event?.mapsUrl || "",
    note: event?.note || "",
    country: event?.country || "",
  };
}

function ChevronLeftIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path
        d="M15 6l-6 6 6 6"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.9"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function LockIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <rect x="5" y="10" width="14" height="10" rx="2" fill="none" stroke="currentColor" strokeWidth="1.8" />
      <path
        d="M8 10V8a4 4 0 0 1 8 0v2"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
      />
    </svg>
  );
}

function TechIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <rect x="4" y="6" width="16" height="12" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.8" />
      <path d="M8 10h8M8 14h5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  );
}

function VenueWithMaps({ venue, city = "", mapsUrl = "" }) {
  const t = useT();
  const href = resolveMapsUrl({ mapsUrl, venue, city });
  if (!venue && !href) return null;
  const mapsLabel = venue || t("event.location");
  return (
    <span className="venue-with-maps">
      {venue ? <span className="venue-with-maps-name">{venue}</span> : null}
      {href ? (
        <a
          className="venue-maps-btn"
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          title={t("event.openMaps")}
          aria-label={t("event.openMapsFor", { name: mapsLabel })}
        >
          <MapsPinIcon />
        </a>
      ) : null}
    </span>
  );
}

function MapsPinIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path
        d="M12 21s6.5-5.2 6.5-11a6.5 6.5 0 1 0-13 0c0 5.8 6.5 11 6.5 11z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinejoin="round"
      />
      <circle cx="12" cy="10" r="2.2" fill="none" stroke="currentColor" strokeWidth="1.8" />
    </svg>
  );
}

function ShowIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path
        d="M5 7h14v11H5zM9 7V5.5A3 3 0 0 1 15 5.5V7"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinejoin="round"
      />
      <path d="M9 12h6" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  );
}

function HonorarIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <circle cx="12" cy="12" r="7.25" fill="none" stroke="currentColor" strokeWidth="1.8" />
      <path
        d="M12 8v8M14.5 9.5c0-1-1.1-1.75-2.5-1.75s-2.5.75-2.5 1.75 1.1 1.75 2.5 1.75 2.5.75 2.5 1.75-1.1 1.75-2.5 1.75-2.5-.75-2.5-1.75"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
      />
    </svg>
  );
}
