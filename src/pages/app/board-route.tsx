// pages/app/board-route.tsx
//
// The board at /freeform/:storyId is the sandbox, except for a shared demo
// project, which is the corkboard's and must never be moved onto the merged
// board (lib/boardRoute.ts).
import React from 'react';
import { Navigate, useParams } from 'react-router-dom';
import FreeformSandbox from './freeform-sandbox';
import { boardPath, isDemoStory } from '../../lib/boardRoute';

export default function BoardRoute() {
  const { storyId } = useParams<{ storyId: string }>();
  if (isDemoStory(storyId)) return <Navigate to={boardPath(storyId!)} replace />;
  return <FreeformSandbox />;
}
