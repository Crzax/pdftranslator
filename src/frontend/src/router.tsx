import { createBrowserRouter } from 'react-router-dom'

import { LibraryPage } from '@/features/library/LibraryPage'
import { ReaderPage } from '@/features/reader/ReaderPage'
import { SettingsPage } from '@/features/settings/SettingsPage'
import { VocabularyPage } from '@/features/vocabulary/VocabularyPage'

export const router = createBrowserRouter([
  { path: '/', element: <LibraryPage /> },
  { path: '/read/:id', element: <ReaderPage /> },
  { path: '/vocabulary', element: <VocabularyPage /> },
  { path: '/settings', element: <SettingsPage /> },
  { path: '*', element: <LibraryPage /> },
])
