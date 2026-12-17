import { useState, useCallback, useRef, useEffect } from 'react'
import { Routes, Route, useNavigate, useLocation } from 'react-router-dom'
import Login from './components/Login'
import Header from './components/Header'
import ServiceNav from './components/ServiceNav'
import LandingPage from './components/LandingPage'
import ResultsPage from './components/ResultsPage'
import PreviousAssessmentsPage from './components/PreviousAssessmentsPage'
import MigrationBanner from './components/MigrationBanner'
import ConditionGuidancePage from './components/ConditionGuidancePage'
import ArchivedAssessmentsPage from './components/ArchivedAssessmentsPage'
import KnowledgeBasePage from './components/KnowledgeBasePage'
import { STAGES } from './constants/stages'
import { stageScore, normalizeScore } from './utils/scoring'
import { addAuditEntry, getAuditEntries } from './utils/auditStorage'
import { saveAssessment, saveInProgress, removeInProgress, removeSavedAssessment, generateId, setEditingId, getEditingId, clearEditingId } from './utils/assessmentStorage'
import { getLinkedEvidence } from './utils/linkedEvidence'
import { knowledgeConditionsForPathway } from './constants/niceHtg'
import { hasLocalDataToMigrate } from './utils/migrateLocalStorage'

const TOTAL_DIMENSIONS = STAGES.reduce((acc, s) => acc + s.dimensions.length, 0)

// Per-request timeout: the server caps at 60s (vercel.json), so anything still
// pending well past that is a stalled connection — fail clearly instead of
// spinning forever. onRetry(message) surfaces the 429 back-off to the UI.
const ASSESS_TIMEOUT_MS = 90000

async function callAssessDimension(pathway, linkedEvidence, stage, dimension, signal, attempt = 0, onRetry) {
  const localCtrl = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => { timedOut = true; localCtrl.abort() }, ASSESS_TIMEOUT_MS)
  const relayAbort = () => localCtrl.abort()
  signal?.addEventListener('abort', relayAbort)

  let res
  try {
    res = await fetch('/api/assess', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'dimension',
        pathway,
        conditions: knowledgeConditionsForPathway(pathway),
        linkedEvidence: linkedEvidence.length ? linkedEvidence : undefined,
        stage: { number: stage.number, name: stage.name, question: stage.question },
        dimension: {
          id: dimension.id,
          check: dimension.check,
          evidenceSources: dimension.evidenceSources,
          criteria: dimension.criteria
        }
      }),
      signal: localCtrl.signal
    })
  } catch (e) {
    // Distinguish our timeout from a user-initiated "Stop assessment" abort
    if (timedOut) throw new Error('Assessment timed out — the server took too long to respond. Please try again.')
    throw e
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', relayAbort)
  }

  if (res.status === 429 && attempt < 2) {
    onRetry?.(`Rate-limited by the AI service — retrying in 30s… (attempt ${attempt + 2} of 3)`)
    await new Promise((resolve, reject) => {
      const t = setTimeout(resolve, 30000)
      signal?.addEventListener('abort', () => { clearTimeout(t); reject(new DOMException('Aborted', 'AbortError')) })
    })
    return callAssessDimension(pathway, linkedEvidence, stage, dimension, signal, attempt + 1, onRetry)
  }

  if (!res.ok) {
    const body = await res.text().catch(() => '')
    throw new Error(`API error ${res.status}${body ? ': ' + body.slice(0, 200) : ''}`)
  }

  const text = await res.text()
  const clean = text.replace(/```json\n?/g, '').replace(/```\n?/g, '').trim()
  const match = clean.match(/\{[\s\S]*\}/)
  if (!match) throw new Error(`No JSON in response: ${clean.slice(0, 100)}`)
  const data = JSON.parse(match[0])
  if (data.rationale) data.rationale = data.rationale.replace(/<\/?cite[^>]*>/g, '').replace(/\s{2,}/g, ' ').trim()
  if (data.score) data.score = normalizeScore(data.score) ?? data.score
  return data
}

// Runs all unscored dimensions independently of React state.
// Used when the user navigates away while an assessment is in progress.
// Fire-and-forget: caller does not await.
async function runDetachedAssessment({ pathway, htgRef, linkedEvidence, inProgressId, savedBy, stageResults, overrides, auditEntries }) {
  const id = inProgressId ?? generateId()
  const results = JSON.parse(JSON.stringify(stageResults))
  for (const stage of STAGES) {
    for (const dimension of stage.dimensions) {
      const stageData = results[stage.id]
      const dim = stageData?.dimensions?.find(d => d.id === dimension.id)
      if (dim?.score) continue
      try {
        const result = await callAssessDimension(pathway, linkedEvidence, stage, dimension, null)
        if (stageData) {
          stageData.dimensions = stageData.dimensions.map(d =>
            d.id === dimension.id
              ? { ...d, loading: false, score: result.score, rationale: result.rationale, sources: result.sources ?? [] }
              : d
          )
        }
        await saveInProgress({
          id,
          savedAt: new Date().toISOString(),
          savedBy: savedBy ?? null,
          pathway,
          htgRef: htgRef ?? null,
          completedDimensions: countCompleted(results),
          totalDimensions: TOTAL_DIMENSIONS,
          stageResults: results,
          overrides: overrides ?? {},
          auditEntries: auditEntries ?? [],
        })
      } catch {
        // Continue despite errors — best-effort background completion
      }
    }
  }
}

async function callFetchSummary(pathway, stageResults, signal) {
  const response = await fetch('/api/assess', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      type: 'summary',
      pathway,
      stageResults: STAGES.map(stage => ({
        number: stage.number,
        name: stage.name,
        score: stageScore(stageResults[stage.id]?.dimensions ?? [])?.rating ?? 'Unknown',
        rationale: stageResults[stage.id]?.dimensions?.[0]?.rationale?.slice(0, 100) ?? ''
      }))
    }),
    signal
  })
  return await response.text()
}

function initStageResults() {
  const initial = {}
  STAGES.forEach(s => {
    initial[s.id] = {
      dimensions: s.dimensions.map(d => ({ id: d.id, loading: false, score: null, rationale: null, sources: [] }))
    }
  })
  return initial
}

function updateDimension(prev, stageId, dimensionId, patch) {
  return {
    ...prev,
    [stageId]: {
      ...prev[stageId],
      dimensions: prev[stageId].dimensions.map(d =>
        d.id === dimensionId ? { ...d, ...patch } : d
      )
    }
  }
}

// Ensure stored results contain an entry for every current dimension, preserving
// existing scores and adding any missing dimensions (e.g. ones added to the
// framework after the assessment was saved) as unscored. Without this, resuming
// or editing an assessment saved under an older framework would silently drop
// new dimensions — they would render but never persist when scored.
function reconcileStageResults(stored) {
  const base = stored ?? {}
  const out = {}
  for (const stage of STAGES) {
    const storedStage = base[stage.id] ?? {}
    const byId = new Map((storedStage.dimensions ?? []).map(d => [d.id, d]))
    out[stage.id] = {
      ...storedStage,
      dimensions: stage.dimensions.map(def =>
        byId.get(def.id) ?? { id: def.id, loading: false, score: null, rationale: null, sources: [] }
      ),
    }
  }
  return out
}

function countCompleted(stageResults) {
  return STAGES.reduce((acc, s) =>
    acc + (stageResults[s.id]?.dimensions?.filter(d => d.score).length ?? 0), 0)
}

function Assessor({ onSignOut }) {
  const username = sessionStorage.getItem('rfw_username') ?? ''
  const navigate = useNavigate()
  const location = useLocation()
  const [showMigration, setShowMigration] = useState(() => hasLocalDataToMigrate())

  const [pathway, setPathway] = useState('')
  const [htgRef, setHtgRef] = useState(null)
  const [stageResults, setStageResults] = useState({})
  const [summaryText, setSummaryText] = useState(null)
  const [summaryLoading, setSummaryLoading] = useState(false)
  const [loading, setLoading] = useState(false)
  const [overrides, setOverrides] = useState({})
  const [auditEntries, setAuditEntries] = useState([])
  const [currentInProgressId, setCurrentInProgressId] = useState(null)
  const [linkedEvidence, setLinkedEvidence] = useState([])
  const abortRef = useRef(null)
  const [originalSavedRecord, setOriginalSavedRecord] = useState(null)
  const [summaryOutdated, setSummaryOutdated] = useState(false)

  // Refs so async handlers always see fresh values without stale closures
  const stageResultsRef = useRef({})
  const pathwayRef = useRef('')
  const htgRefRef = useRef(null)
  const overridesRef = useRef({})
  const auditEntriesRef = useRef([])
  const linkedEvidenceRef = useRef([])
  const inProgressIdRef = useRef(null)
  const loadingRef = useRef(false)
  // Prevents double-detach when both handleBack and location.pathname effect fire
  const detachedRef = useRef(false)

  // On mount: clear any stale editing marker left by a previous page refresh mid-edit
  useEffect(() => { clearEditingId() }, [])

  // If the user navigates away from /assess without using a proper exit button
  // (e.g. via ServiceNav), detach any running assessment and clear the editing marker.
  useEffect(() => {
    if (location.pathname !== '/assess') {
      if (pathwayRef.current) {
        detachRunningAssessment()
        abortRef.current?.abort()
        setLoading(false)
      }
      if (originalSavedRecord) {
        clearEditingId()
        setOriginalSavedRecord(null)
      }
    }
  }, [location.pathname]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { stageResultsRef.current = stageResults }, [stageResults])
  useEffect(() => { pathwayRef.current = pathway }, [pathway])
  useEffect(() => { htgRefRef.current = htgRef }, [htgRef])
  useEffect(() => { overridesRef.current = overrides }, [overrides])
  useEffect(() => { auditEntriesRef.current = auditEntries }, [auditEntries])
  useEffect(() => { linkedEvidenceRef.current = linkedEvidence }, [linkedEvidence])
  useEffect(() => { inProgressIdRef.current = currentInProgressId }, [currentInProgressId])
  useEffect(() => { loadingRef.current = loading }, [loading])

  // Detaches any running assessment from React state so it can complete in the background.
  // Call before resetting state or navigating away. Fire-and-forget.
  // Guards against double-calls (e.g. handleBack + location.pathname effect both fire).
  function detachRunningAssessment() {
    if (!pathwayRef.current) return
    if (detachedRef.current) return

    // Only launch a background job if there are actually unscored dimensions
    const hasUnscored = STAGES.some(stage =>
      stage.dimensions.some(dim => {
        const d = stageResultsRef.current[stage.id]?.dimensions?.find(x => x.id === dim.id)
        return !d?.score
      })
    )
    if (!hasUnscored) return

    detachedRef.current = true
    const id = inProgressIdRef.current ?? generateId()
    if (!inProgressIdRef.current) {
      inProgressIdRef.current = id
      setCurrentInProgressId(id)
    }
    runDetachedAssessment({
      pathway: pathwayRef.current,
      htgRef: htgRefRef.current,
      linkedEvidence: linkedEvidenceRef.current,
      inProgressId: id,
      savedBy: username,
      stageResults: JSON.parse(JSON.stringify(stageResultsRef.current)),
      overrides: overridesRef.current,
      auditEntries: auditEntriesRef.current,
    })
  }

  // Fire-and-forget auto-save — called after every dimension completes
  function saveProgressSnapshot(newStageResults) {
    if (!pathwayRef.current) return
    const completed = countCompleted(newStageResults)
    const id = inProgressIdRef.current || generateId()
    saveInProgress({
      id,
      savedAt: new Date().toISOString(),
      savedBy: username,
      pathway: pathwayRef.current,
      completedDimensions: completed,
      totalDimensions: TOTAL_DIMENSIONS,
      stageResults: newStageResults,
      overrides: overridesRef.current,
      auditEntries: auditEntriesRef.current
    }) // intentionally not awaited — background save
    if (!inProgressIdRef.current) {
      inProgressIdRef.current = id
      setCurrentInProgressId(id)
    }
  }

  // Navigate to results with fresh state
  const handleNavigate = useCallback((newPathway, newHtgRef = null) => {
    detachRunningAssessment()
    abortRef.current?.abort()

    // Create the in-progress record immediately so it appears in the
    // incomplete assessments list as soon as the assessment is started.
    const newId = generateId()
    const initialResults = initStageResults()
    inProgressIdRef.current = newId
    saveInProgress({
      id: newId,
      savedAt: new Date().toISOString(),
      savedBy: username,
      pathway: newPathway,
      htgRef: newHtgRef ?? null,
      completedDimensions: 0,
      totalDimensions: TOTAL_DIMENSIONS,
      stageResults: initialResults,
      overrides: {},
      auditEntries: [],
    })

    detachedRef.current = false
    setHtgRef(newHtgRef ?? null)
    setPathway(newPathway)
    setOverrides({})
    setAuditEntries(getAuditEntries(newPathway))
    setSummaryText(null)
    setSummaryLoading(false)
    setLoading(false)
    setStageResults(initialResults)
    setCurrentInProgressId(newId)
    setLinkedEvidence(getLinkedEvidence(newPathway))
    setOriginalSavedRecord(null)
    setSummaryOutdated(false)
    navigate('/assess')
    window.scrollTo(0, 0)
  }, [navigate])

  // Load a saved assessment back into the editor
  // The record stays in saved until the user saves a new version — only an
  // editingId marker hides it from the completed list while editing is in progress
  function handleEditAssessment(record) {
    detachRunningAssessment()
    abortRef.current?.abort()
    setEditingId(record.id)
    setOriginalSavedRecord(record)
    setSummaryOutdated(false)
    setHtgRef(record.htgRef ?? null)
    setPathway(record.pathway)
    setLinkedEvidence(getLinkedEvidence(record.pathway))
    setStageResults(reconcileStageResults(record.stageResults))
    setOverrides(record.overrides ?? {})
    setAuditEntries(record.auditEntries ?? [])
    setSummaryText(record.summaryText ?? null)
    setSummaryLoading(false)
    setLoading(false)
    setCurrentInProgressId(null)
    inProgressIdRef.current = null
    navigate('/assess')
    window.scrollTo(0, 0)
  }

  async function handleExitEditWithoutSaving() {
    detachRunningAssessment()
    abortRef.current?.abort()
    clearEditingId()
    if (inProgressIdRef.current) {
      removeInProgress(inProgressIdRef.current) // fire-and-forget
    }
    setOriginalSavedRecord(null)
    setCurrentInProgressId(null)
    inProgressIdRef.current = null
    setLoading(false)
    navigate('/completed-assessments')
    window.scrollTo(0, 0)
  }

  // Resume an in-progress assessment
  function handleResumeAssessment(record) {
    detachedRef.current = false
    abortRef.current?.abort()
    setHtgRef(record.htgRef ?? null)
    setPathway(record.pathway)
    setLinkedEvidence(getLinkedEvidence(record.pathway))
    setStageResults(reconcileStageResults(record.stageResults))
    setOverrides(record.overrides ?? {})
    setAuditEntries(record.auditEntries ?? [])
    setSummaryText(null)
    setSummaryLoading(false)
    setLoading(false)
    setCurrentInProgressId(record.id)
    navigate('/assess')
    window.scrollTo(0, 0)
  }

  // Save completed assessment and go to previous assessments page
  async function handleSaveAssessment() {
    const record = {
      id: generateId(),
      savedAt: new Date().toISOString(),
      savedBy: username,
      pathway,
      htgRef: htgRef ?? null,
      stageResults,
      overrides,
      auditEntries,
      summaryText
    }
    await saveAssessment(record)
    if (originalSavedRecord) await removeSavedAssessment(originalSavedRecord.id)
    clearEditingId()
    if (currentInProgressId) removeInProgress(currentInProgressId) // fire-and-forget
    setCurrentInProgressId(null)
    setOriginalSavedRecord(null)
    setSummaryOutdated(false)
    navigate('/completed-assessments')
    window.scrollTo(0, 0)
  }

  // Save in-progress state and return to landing
  async function handleSaveAndExit() {
    detachRunningAssessment()
    const id = currentInProgressId || generateId()
    const completed = countCompleted(stageResults)
    const record = {
      id,
      savedAt: new Date().toISOString(),
      savedBy: username,
      pathway,
      htgRef: htgRef ?? null,
      completedDimensions: completed,
      totalDimensions: TOTAL_DIMENSIONS,
      stageResults,
      overrides,
      auditEntries
    }
    await saveInProgress(record)
    setCurrentInProgressId(id)
    setOriginalSavedRecord(null)
    setSummaryOutdated(false)
    abortRef.current?.abort()
    setLoading(false)
    navigate('/')
    window.scrollTo(0, 0)
  }

  // Assess a single dimension
  async function handleAssessDimension(stageId, dimensionId) {
    const stage = STAGES.find(s => s.id === stageId)
    const dimension = stage?.dimensions.find(d => d.id === dimensionId)
    if (!stage || !dimension) return

    const signal = abortRef.current?.signal

    // Surface the 429 back-off to the dimension card while it waits
    const onRetry = (notice) => {
      const r = updateDimension(stageResultsRef.current, stageId, dimensionId, { notice })
      stageResultsRef.current = r
      setStageResults(r)
    }

    const withLoading = updateDimension(stageResultsRef.current, stageId, dimensionId, { loading: true, error: false, score: null, rationale: null, sources: [], notice: null })
    stageResultsRef.current = withLoading
    setStageResults(withLoading)

    try {
      const result = await callAssessDimension(pathwayRef.current, linkedEvidenceRef.current, stage, dimension, signal, 0, onRetry)
      const newResults = updateDimension(stageResultsRef.current, stageId, dimensionId, {
        loading: false,
        notice: null,
        score: result.score,
        rationale: result.rationale,
        sources: result.sources ?? []
      })
      stageResultsRef.current = newResults
      setStageResults(newResults)
      setSummaryOutdated(true)
      saveProgressSnapshot(newResults)
    } catch (e) {
      if (e.name === 'AbortError') {
        const reset = updateDimension(stageResultsRef.current, stageId, dimensionId, { loading: false, notice: null })
        stageResultsRef.current = reset
        setStageResults(reset)
        return
      }
      console.error('Assessment failed:', e)
      const errResult = updateDimension(stageResultsRef.current, stageId, dimensionId, { loading: false, notice: null, error: e.message || 'Unknown error' })
      stageResultsRef.current = errResult
      setStageResults(errResult)
    }
  }

  // Assess all unscored dimensions in a stage sequentially.
  // skipScored=true (default) continues from where left off; false re-scores everything.
  async function handleAssessStage(stageId, skipScored = true) {
    const controller = new AbortController()
    abortRef.current = controller
    setLoading(true)

    const stage = STAGES.find(s => s.id === stageId)

    for (const dimension of stage.dimensions) {
      if (controller.signal.aborted) break

      if (skipScored) {
        const current = stageResultsRef.current
        const dim = current[stageId]?.dimensions?.find(d => d.id === dimension.id)
        if (dim?.score) continue
      }

      const withLoading = updateDimension(stageResultsRef.current, stageId, dimension.id, { loading: true })
      stageResultsRef.current = withLoading
      setStageResults(withLoading)

      try {
        const result = await callAssessDimension(pathwayRef.current, linkedEvidenceRef.current, stage, dimension, controller.signal)
        const newResults = updateDimension(stageResultsRef.current, stageId, dimension.id, {
          loading: false,
          score: result.score,
          rationale: result.rationale,
          sources: result.sources ?? []
        })
        stageResultsRef.current = newResults
        setStageResults(newResults)
        setSummaryOutdated(true)
        saveProgressSnapshot(newResults)
      } catch (e) {
        if (controller.signal.aborted) {
          const reset = updateDimension(stageResultsRef.current, stageId, dimension.id, { loading: false })
          stageResultsRef.current = reset
          setStageResults(reset)
          break
        }
        console.error('Assessment failed:', e)
        const errResult = updateDimension(stageResultsRef.current, stageId, dimension.id, { loading: false, error: e.message || 'Unknown error' })
        stageResultsRef.current = errResult
        setStageResults(errResult)
      }
    }

    setLoading(false)
  }

  // Assess all dimensions across all stages sequentially.
  // skipScored=true continues from where left off; false (default) re-scores everything.
  async function handleAssessAll(skipScored = false) {
    const controller = new AbortController()
    abortRef.current = controller
    setLoading(true)
    setSummaryText(null)
    setSummaryOutdated(false)

    for (const stage of STAGES) {
      if (controller.signal.aborted) break

      for (const dimension of stage.dimensions) {
        if (controller.signal.aborted) break

        if (skipScored) {
          const dim = stageResultsRef.current[stage.id]?.dimensions?.find(d => d.id === dimension.id)
          if (dim?.score) continue
        }

        const withLoading = updateDimension(stageResultsRef.current, stage.id, dimension.id, { loading: true })
        stageResultsRef.current = withLoading
        setStageResults(withLoading)

        try {
          const result = await callAssessDimension(pathwayRef.current, linkedEvidenceRef.current, stage, dimension, controller.signal)
          const newResults = updateDimension(stageResultsRef.current, stage.id, dimension.id, {
            loading: false,
            score: result.score,
            rationale: result.rationale,
            sources: result.sources ?? []
          })
          stageResultsRef.current = newResults
          setStageResults(newResults)
          saveProgressSnapshot(newResults)
        } catch (e) {
          if (controller.signal.aborted) {
            const reset = updateDimension(stageResultsRef.current, stage.id, dimension.id, { loading: false })
            stageResultsRef.current = reset
            setStageResults(reset)
            break
          }
          console.error('Assessment failed:', e)
          const errResult = updateDimension(stageResultsRef.current, stage.id, dimension.id, { loading: false, error: e.message || 'Unknown error' })
          stageResultsRef.current = errResult
          setStageResults(errResult)
        }
      }
    }

    setLoading(false)
  }

  // Generate summary from current scored results
  async function handleGenerateSummary() {
    const controller = new AbortController()
    abortRef.current = controller
    setSummaryLoading(true)
    setSummaryText(null)
    try {
      const summary = await callFetchSummary(pathwayRef.current, stageResultsRef.current, controller.signal)
      setSummaryText(summary)
      setSummaryOutdated(false)
    } catch (e) {
      if (!controller.signal.aborted) setSummaryText('Unable to generate summary — please retry.')
    } finally {
      setSummaryLoading(false)
    }
  }

  function handleCancel() {
    abortRef.current?.abort()
    setLoading(false)
  }

  function handleOverride(dimensionId, overrideData, auditData) {
    setSummaryOutdated(true)
    setOverrides(prev => ({ ...prev, [dimensionId]: overrideData }))
    addAuditEntry(auditData)
    setAuditEntries(getAuditEntries(pathway))
  }

  function handleBack() {
    detachRunningAssessment()
    abortRef.current?.abort()
    setStageResults({})
    setSummaryText(null)
    setLoading(false)
    setOverrides({})
    setAuditEntries([])
    setCurrentInProgressId(null)
    navigate('/')
    window.scrollTo(0, 0)
  }

  return (
    <div style={{ minHeight: '100vh', background: '#f0f4f5' }}>
      <Header onSignOut={onSignOut} username={username} />
      <ServiceNav />
      <div className="rfw-wrapper">
        {showMigration && <MigrationBanner onDone={() => setShowMigration(false)} />}
        <Routes>
          <Route path="/" element={
            <LandingPage
              onAssess={handleNavigate}
              loading={loading}
              onResume={handleResumeAssessment}
            />
          } />
          <Route path="/assess" element={
            <ResultsPage
              pathway={pathway}
              htgRef={htgRef}
              stageResults={stageResults}
              summaryText={summaryText}
              summaryLoading={summaryLoading}
              onBack={handleBack}
              overrides={overrides}
              onOverride={handleOverride}
              auditEntries={auditEntries}
              loading={loading}
              onCancel={handleCancel}
              onAssessDimension={handleAssessDimension}
              onAssessStage={handleAssessStage}
              onReassessStage={(id) => handleAssessStage(id, false)}
              onAssessAll={handleAssessAll}
              onContinueAll={() => handleAssessAll(true)}
              onGenerateSummary={handleGenerateSummary}
              onSaveAssessment={handleSaveAssessment}
              onSaveAndExit={handleSaveAndExit}
              isEditingFromSaved={!!originalSavedRecord}
              onExitWithoutSaving={originalSavedRecord ? handleExitEditWithoutSaving : null}
              summaryOutdated={summaryOutdated}
            />
          } />
          <Route path="/condition-list" element={
            <ConditionGuidancePage
              onAssess={pathway => { handleNavigate(pathway) }}
            />
          } />
          <Route path="/completed-assessments" element={
            <PreviousAssessmentsPage
              onBack={() => { navigate('/'); window.scrollTo(0, 0) }}
              onEdit={handleEditAssessment}
              username={username}
            />
          } />
          <Route path="/archived-assessments" element={<ArchivedAssessmentsPage />} />
          <Route path="/knowledge-base" element={<KnowledgeBasePage />} />
        </Routes>
      </div>
    </div>
  )
}

export default function App() {
  const [authed, setAuthed] = useState(() => sessionStorage.getItem('rfw_auth') === '1')
  const navigate = useNavigate()
  const prevAuthed = useRef(authed)

  useEffect(() => {
    if (!prevAuthed.current && authed) {
      navigate('/', { replace: true })
    }
    prevAuthed.current = authed
  }, [authed, navigate])

  function handleSignOut() {
    sessionStorage.removeItem('rfw_auth')
    sessionStorage.removeItem('rfw_username')
    setAuthed(false)
  }

  if (!authed) return <Login onSuccess={() => setAuthed(true)} />
  return <Assessor onSignOut={handleSignOut} />
}
