import { type CollisionDetection, closestCorners, pointerWithin } from '@dnd-kit/core';
import { isDraggingFolder } from './dragDropHelpers';

/**
 * Keep nested album targets out of folder drags. A pointer outside all targets
 * cancels a drop, while keyboard drags use the translated rectangle.
 */
export const customCollisionDetection: CollisionDetection = args => {
  const folderDrag = isDraggingFolder(String(args.active.id));
  const droppableContainers = args.droppableContainers.filter(({ id }) =>
    folderDrag ? isDraggingFolder(String(id)) : /^(album:|ghost-)/.test(String(id))
  );
  const detect = args.pointerCoordinates ? pointerWithin : closestCorners;
  return detect({ ...args, droppableContainers });
};
