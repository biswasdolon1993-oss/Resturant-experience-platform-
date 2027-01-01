import GuestExperience from './guest-experience';

export default async function GuestTablePage({ params }: { params: Promise<{ qrSecret: string }> }) {
  const { qrSecret } = await params;
  return <GuestExperience qrSecret={qrSecret} />;
}
