import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { createBrowserRouter, RouterProvider } from 'react-router-dom'

import { LibraryPage } from '@/features/library/LibraryPage'
import { ReaderPage } from '@/features/reader/ReaderPage'
import { SettingsPage } from '@/features/settings/SettingsPage'
import { VocabularyPage } from '@/features/vocabulary/VocabularyPage'
import './styles/app.css'

const router = createBrowserRouter([
  { path: '/', element: <LibraryPage /> },
  { path: '/read/:id', element: <ReaderPage /> },
  { path: '/vocabulary', element: <VocabularyPage /> },
  { path: '/settings', element: <SettingsPage /> },
  { path: '*', element: <LibraryPage /> },
])

const container = document.getElementById('root')
if (!container) throw new Error('缺少 #root 挂载点')

createRoot(container).render(
  <StrictMode>
    <RouterProvider router={router} />
  </StrictMode>,
)
