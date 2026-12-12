import { useConfigSave } from '../utils/configHelpers';
import { trackConfigSettingsSaved } from '../../../../utils/analytics';
import type { ConfigData, SectionProps } from '../types';

export interface OptimizationProps extends SectionProps {
  config: ConfigData | null;
  originalConfig: ConfigData | null;
  setConfig: (config: ConfigData) => void;
  setOriginalConfig: (config: ConfigData) => void;
  savingSection: string | null;
  setSavingSection: (section: string | null) => void;
}

type Optimization = ConfigData['environment']['optimization'];
type Patch = Partial<Omit<Optimization, 'images'>> & { images?: Partial<Optimization['images']> };

// Each card owns its draft. Update the page's saved configuration only after
// the API accepts this card, keeping unrelated settings out of the request.
export function useOptimizationSave({
  config, setConfig, setOriginalConfig, savingSection, setSavingSection, setMessage,
}: OptimizationProps) {
  const { save } = useConfigSave(setMessage);
  return async (section: string, patch: Patch) => {
    if (!config || savingSection !== null) return false;
    setSavingSection(section);
    try {
      if (!await save({ environment: { optimization: patch } }, section)) return false;
      const previous = config.environment.optimization;
      const optimization = {
        ...previous,
        ...patch,
        images: { ...previous?.images, ...patch.images },
        ...(patch.video && { video: { ...previous?.video, ...patch.video } }),
      };
      const saved = { ...config, environment: { ...config.environment, optimization } };
      setConfig(saved);
      setOriginalConfig(saved);
      trackConfigSettingsSaved(section);
      return true;
    } finally {
      setSavingSection(null);
    }
  };
}
