/**
 * Choose another tenant role for an admin in a centered modal: the five roles with what each may
 * do, the current one preselected. Choosing hands the role to the page, which asks for a
 * confirmation before it calls the API.
 */
import React, { useState } from 'react';
import { Modal, Radio, Space, Typography } from 'antd';
import type { AdminRole, IAdminUser } from '../../interfaces';
import { ROLE_LABEL, ROLE_OPTIONS } from './admin-user-labels';

const { Paragraph, Text } = Typography;

const MODAL_WIDTH = 560;

const ChangeRoleDialog: React.FC<{
  admin: IAdminUser;
  onChoose: (admin: IAdminUser, role: AdminRole) => void;
  onClose: () => void;
}> = ({ admin, onChoose, onClose }) => {
  const [role, setRole] = useState<AdminRole>(admin.role);
  const unchanged = role === admin.role;

  return (
    <Modal
      open
      title={`Change the role of ${admin.name}`}
      width={MODAL_WIDTH}
      okText="Continue"
      okButtonProps={{ disabled: unchanged }}
      onOk={() => onChoose(admin, role)}
      onCancel={onClose}
      destroyOnHidden
      styles={{ body: { maxHeight: 'calc(100vh - 240px)', overflowY: 'auto' } }}
    >
      <Paragraph>
        {admin.name} ({admin.email}) is <Text strong>{ROLE_LABEL[admin.role] ?? admin.role}</Text>.
        Every role acts in this tenant only, and none makes the person a platform admin.
      </Paragraph>
      <Radio.Group
        value={role}
        onChange={(e) => setRole(e.target.value as AdminRole)}
        aria-label="New role"
      >
        <Space direction="vertical" size={8}>
          {ROLE_OPTIONS.map((option) => (
            <Radio key={option.value} value={option.value}>
              <Text strong>{option.label}</Text>
              {option.value === admin.role && <Text type="secondary"> (current)</Text>}
              <Text type="secondary" style={{ display: 'block', fontSize: 12 }}>
                {option.description}
              </Text>
            </Radio>
          ))}
        </Space>
      </Radio.Group>
    </Modal>
  );
};

export const ChangeRoleModal: React.FC<{
  /** The admin whose role changes; null while closed. */
  admin: IAdminUser | null;
  onChoose: (admin: IAdminUser, role: AdminRole) => void;
  onClose: () => void;
}> = ({ admin, onChoose, onClose }) => {
  if (!admin) return null;
  return <ChangeRoleDialog key={admin.id} admin={admin} onChoose={onChoose} onClose={onClose} />;
};
