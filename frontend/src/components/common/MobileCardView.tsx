/**
 * Mobile card view — renders table data as stacked cards on small screens.
 * Pass the same dataSource and a renderCard function.
 * On >=768px, renders children (the normal table). On <768px, renders cards.
 */
import React from 'react';
import { Card, Grid, Skeleton, Space } from 'antd';

const { useBreakpoint } = Grid;

interface MobileCardViewProps<T> {
  dataSource: T[];
  renderCard: (item: T, index: number) => React.ReactNode;
  children: React.ReactNode;
  loading?: boolean;
  mobileEmpty?: React.ReactNode;
  mobileFooter?: React.ReactNode;
}

export function MobileCardView<T>({
  dataSource,
  renderCard,
  children,
  loading,
  mobileEmpty,
  mobileFooter,
}: MobileCardViewProps<T>): React.ReactElement {
  const screens = useBreakpoint();
  const isMobile = !screens.md;

  if (isMobile && loading) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        {[0, 1, 2].map((i) => (
          <Card key={i} size="small">
            <Skeleton active paragraph={{ rows: 2 }} />
          </Card>
        ))}
      </div>
    );
  }

  if (!isMobile) {
    return <>{children}</>;
  }

  return (
    <>
      {dataSource.length === 0 && mobileEmpty ? (
        mobileEmpty
      ) : (
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          {dataSource.map((item, index) => (
            <div key={index} className="content-appear">
              {renderCard(item, index)}
            </div>
          ))}
        </Space>
      )}
      {mobileFooter}
    </>
  );
}
