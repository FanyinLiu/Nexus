import { Component, Suspense, lazy, useCallback, useState } from 'react'
import type { ErrorInfo, ReactNode } from 'react'
import './App.css'
import './styles/panel-notifications.css'
import './styles/panel-toolbar-controls.css'
import './styles/panel-companion.css'
import { useAppController } from './controllers'
import { PetView } from './views/PetView.tsx'
import { t as translate } from '../i18n/runtime.ts'
import { formatComponentStackForLog, formatErrorBoundaryDetail } from './errorBoundarySupport.ts'

class AppErrorBoundary extends Component<
  { children: ReactNode },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null }

  static getDerivedStateFromError(error: Error) {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(
      '[App] Uncaught render error:',
      formatErrorBoundaryDetail(error, translate('app.error_boundary.unknown_detail')),
      formatComponentStackForLog(info.componentStack),
    )
  }

  render() {
    if (this.state.error) {
      return (
        <div className="app-error-fallback" role="alert">
          <div className="app-error-fallback__card">
            <span className="app-error-fallback__eyebrow">Nexus</span>
            <h1>{translate('app.error_boundary.title')}</h1>
            <p>{translate('app.error_boundary.body')}</p>
            <pre className="app-error-fallback__detail">
              {formatErrorBoundaryDetail(this.state.error, translate('app.error_boundary.unknown_detail'))}
            </pre>
            <button
              type="button"
              className="app-error-fallback__button"
              onClick={() => window.location.reload()}
            >
              {translate('app.error_boundary.reload')}
            </button>
          </div>
        </div>
      )
    }
    return this.props.children
  }
}

// Both panel surfaces share a chunk so their focus handlers mount together.
const PanelView = lazy(() => import('./views/index.ts').then(m => ({ default: m.PanelView })))
const ModelSetupOverlay = lazy(() => import('./views/index.ts').then(m => ({ default: m.ModelSetupOverlay })))

const SettingsDrawer = lazy(async () => {
  const module = await import('./settingsDrawerEntry')
  return { default: module.SettingsDrawer }
})

const OnboardingGuide = lazy(async () => {
  const module = await import('../features/onboarding/components/OnboardingGuide')
  return { default: module.OnboardingGuide }
})

function App() {
  const controller = useAppController()
  const [modelSetupOverlayOpen, setModelSetupOverlayOpen] = useState(false)

  const onboardingGuide = controller.overlays.onboardingGuideProps.open ? (
    <Suspense fallback={null}>
      <OnboardingGuide {...controller.overlays.onboardingGuideProps} />
    </Suspense>
  ) : null

  const settingsDrawer = controller.overlays.settingsDrawerProps.open ? (
    <Suspense fallback={null}>
      <SettingsDrawer {...controller.overlays.settingsDrawerProps} />
    </Suspense>
  ) : null
  const competingModalOpen = Boolean(settingsDrawer || onboardingGuide)
  const handleModelSetupVisibilityChange = useCallback((visible: boolean) => {
    setModelSetupOverlayOpen(visible)
  }, [])
  const modelSetupOverlayActive = controller.view === 'panel'
    && modelSetupOverlayOpen
    && !competingModalOpen

  if (controller.view === 'pet') {
    return (
      <AppErrorBoundary>
        <PetView
          {...controller.petView}
          settingsDrawer={settingsDrawer}
          onboardingGuide={onboardingGuide}
        />
      </AppErrorBoundary>
    )
  }

  return (
    <AppErrorBoundary>
      <Suspense fallback={null}>
        <PanelView
          {...controller.panelView}
          settingsDrawer={settingsDrawer}
          onboardingGuide={onboardingGuide}
          modelSetupOverlayOpen={modelSetupOverlayActive}
        />
        <ModelSetupOverlay
          suppressed={competingModalOpen}
          onVisibilityChange={handleModelSetupVisibilityChange}
          speechInputProviderId={controller.panelView.settings.speechInputProviderId}
        />
      </Suspense>
    </AppErrorBoundary>
  )
}

export default App
