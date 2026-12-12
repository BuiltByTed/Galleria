import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import PushNotificationStatus from '../components/PushNotificationStatus';
import { UserCard } from './UserManagement/UserCard';
import { userManagementAPI } from './UserManagement/utils';
import type { User, MessageType } from './UserManagement/types';

interface ProfileSectionProps {
  setMessage: (message: MessageType) => void;
}

export function ProfileSection({ setMessage }: ProfileSectionProps) {
  const { t } = useTranslation();
  const [currentUser, setCurrentUser] = useState<User | null>(null);
  const [failed, setFailed] = useState(false);
  const generation = useRef(0);

  const refresh = useCallback(async () => {
    const id = ++generation.current;
    setFailed(false);
    try {
      const user = await userManagementAPI.fetchCurrentUser();
      if (id === generation.current) setCurrentUser(user);
    } catch {
      if (id === generation.current) setFailed(true);
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  return (
    <div style={{ padding: '1rem 0' }}>
      {failed && (
        <p role="alert" className="account-error">
          {t('userManagement.failedToLoadUsers')}{' '}
          <button type="button" className="btn-secondary" onClick={refresh}>{t('common.retry')}</button>
        </p>
      )}
      {currentUser?.role === 'manager' && <PushNotificationStatus setMessage={setMessage} />}
      {currentUser ? (
        <UserCard user={currentUser} currentUser={currentUser} onRefresh={refresh} setMessage={setMessage} />
      ) : !failed && <p role="status">{t('common.loading')}</p>}
    </div>
  );
}
