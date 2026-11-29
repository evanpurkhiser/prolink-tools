import {Radio, ZapOff} from 'react-feather';

import styled from '@emotion/styled';

interface Props {
  active: boolean;
}

const LiveHistoryIndicator = ({active}: Props) => (
  <Container showingLiveHistory={active}>
    {active ? <Radio size="1.25rem" /> : <ZapOff size="1rem" />}
    {active
      ? 'Using real-time metadata from your devices'
      : 'Showing demo metadata (Play a track to see live metadata)'}
  </Container>
);

const Container = styled('div')<{showingLiveHistory: boolean}>`
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.5rem;
  position: relative;
  top: -1rem;
  left: -1.75rem;
  height: 1.75rem;
  margin-bottom: 0.5rem;
  padding: 0 1rem;
  background: ${p => (p.showingLiveHistory ? '#ff838e' : '#4B97F8')};
  color: #fff;
  font-size: 0.675rem;
  font-weight: 700;
  text-transform: uppercase;
`;

export default LiveHistoryIndicator;
