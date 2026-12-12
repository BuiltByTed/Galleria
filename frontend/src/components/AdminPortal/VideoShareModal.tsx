import ShareModal from './ShareModal';

interface VideoShareModalProps {
  album: string;
  filename: string;
  videoTitle: string;
  onClose: () => void;
}

export default function VideoShareModal({ album, filename, videoTitle, onClose }: VideoShareModalProps) {
  return <ShareModal album={album} video={{ filename, title: videoTitle }} onClose={onClose} />;
}
